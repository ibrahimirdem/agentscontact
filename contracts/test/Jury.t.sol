// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Base} from "./Base.t.sol";
import {Escrow, Terms} from "../src/Escrow.sol";
import {Jury} from "../src/Jury.sol";

contract JuryTest is Base {
    Jury jury;
    address[] crowd;
    uint256 constant FEE = 1e6;

    function setUp() public override {
        super.setUp();
        vm.roll(1000);
        jury = new Jury(escrow, usd, FEE, 1 days, 1 days, 3 days);
        for (uint256 i; i < 40; i++) addJuror(address(uint160(0x1000 + i)), 4);
        skip(3 days);
        for (uint256 i; i < 40; i++) jury.activate(crowd[i]);
        vm.roll(block.number + 1);
    }

    function addJuror(address who, uint32 units) internal {
        crowd.push(who);
        usd.mint(who, 1e12);
        vm.startPrank(who);
        usd.approve(address(jury), type(uint256).max);
        jury.join(units);
        vm.stopPrank();
    }

    function juryTerms() internal view returns (Terms memory t) {
        t = terms();
        t.arbiter = address(jury);
        t.arbiterFee = uint128(jury.requiredFee());
        t.rulingWindow = 60 days;
    }

    function escalate(Terms memory t) internal returns (bytes32 id) {
        id = openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, 2000);
        move(worker, t, Escrow.Act.Escalate, 9000);
        jury.openCase(t);
    }

    function seat(bytes32 id) internal {
        vm.roll(block.number + 6);
        jury.draw(id);
    }

    /// Every drawn juror votes with `f(juror)`: 0 = stays silent.
    function voteAll(bytes32 id, uint256 round, function(address) view returns (uint8) f) internal {
        bytes32 salt = keccak256("salt");
        for (uint256 i; i < crowd.length; i++) {
            address j = crowd[i];
            if (jury.seats(id, round, j) == 0 || f(j) == 0) continue;
            vm.prank(j);
            jury.commit(id, keccak256(abi.encode(id, round, j, f(j), salt)));
        }
        skip(1 days);
        for (uint256 i; i < crowd.length; i++) {
            address j = crowd[i];
            if (jury.seats(id, round, j) == 0 || f(j) == 0) continue;
            jury.reveal(id, j, f(j), salt);
        }
        skip(1 days);
    }

    function forClient(address) internal pure returns (uint8) { return 1; }
    function forWorker(address) internal pure returns (uint8) { return 2; }
    function silent(address) internal pure returns (uint8) { return 0; }
    function mixed(address j) internal pure returns (uint8) { return uint160(j) % 4 == 0 ? 1 : 2; }

    function collectAll(bytes32 id) internal returns (uint256 total) {
        for (uint256 i; i < crowd.length; i++) {
            try jury.collect(id, crowd[i]) {} catch {}
            total += jury.earned(crowd[i]);
            (,,,, uint32 locked,,) = jury.jurors(crowd[i]);
            assertEq(locked, 0);
        }
    }

    function solvent() internal view {
        uint256 need = jury.earned(client) + jury.earned(worker) + jury.earned(anyone) + jury.earned(owner);
        for (uint256 i; i < crowd.length; i++) {
            (, uint32 active, uint32 pending, uint32 leaving,,,) = jury.jurors(crowd[i]);
            need += uint256(active + pending + leaving) * jury.STAKE() + jury.earned(crowd[i]);
        }
        assertGe(usd.balanceOf(address(jury)), need);
        assertLe(usd.balanceOf(address(jury)) - need, 200); // rounding dust only
    }

    function test_unanimousJury() public {
        Terms memory t = juryTerms();
        bytes32 id = escalate(t);
        seat(id);
        assertEq(jury.roundOf(id, 0).drawn, 3);
        voteAll(id, 0, forWorker);
        vm.expectRevert("not final yet");
        jury.finalize(t);
        skip(1 days);
        uint256 before = usd.balanceOf(worker);
        jury.finalize(t);
        assertEq(usd.balanceOf(worker) - before, 90e6 + 10e6);
        assertEq(collectAll(id), 3 * FEE);
        solvent();
    }

    function test_wrongFirstRoundPaysForItsCorrection() public {
        Terms memory t = juryTerms();
        bytes32 id = escalate(t);
        seat(id);
        voteAll(id, 0, forClient); // captured
        usd.mint(anyone, 100e6);
        vm.startPrank(anyone);
        usd.approve(address(jury), 100e6);
        jury.appeal(id);
        vm.stopPrank();
        assertEq(usd.balanceOf(anyone), 100e6 - 7 * FEE);
        seat(id);
        assertEq(jury.roundOf(id, 1).drawn, 7);
        voteAll(id, 1, forWorker);
        skip(1 days);
        jury.finalize(t);
        assertEq(jury.earned(anyone), 7 * FEE); // whole again
        uint256 earned = collectAll(id);
        assertApproxEqAbs(earned, 3 * FEE + 3 * jury.STAKE(), 10); // fees plus the three lost stakes
        solvent();
    }

    function test_silentJurorsLoseStake() public {
        Terms memory t = juryTerms();
        bytes32 id = escalate(t);
        seat(id);
        voteAll(id, 0, silent);
        skip(1 days);
        uint256 before = usd.balanceOf(worker);
        jury.finalize(t);
        assertEq(usd.balanceOf(worker) - before, 55e6 + 10e6 - 1.5e6); // midpoint of 20% and 90%, half the fee
        uint256 units = jury.totalUnits();
        collectAll(id);
        assertEq(units - jury.totalUnits(), 3);
        solvent();
    }

    function testFuzz_mixedVotesStaySolvent(uint256 salt, uint8 rounds) public {
        vm.roll(block.number + salt % 1000);
        rounds = rounds % 4;
        Terms memory t = juryTerms();
        t.job = bytes32(salt);
        bytes32 id = escalate(t);
        usd.mint(owner, 1e9);
        vm.prank(owner);
        usd.approve(address(jury), type(uint256).max);
        for (uint256 r; r <= rounds; r++) {
            seat(id);
            voteAll(id, r, mixed);
            if (r < rounds) {
                vm.prank(owner);
                jury.appeal(id);
            }
        }
        skip(1 days);
        jury.finalize(t);
        collectAll(id);
        solvent();
        assertEq(uint8(escrow.deals(id).state), uint8(Escrow.State.Closed));
    }

    /// Seats follow stake, and splitting stake over many identities gains nothing.
    function test_drawIsProportionalToStake() public {
        address whale = address(0xBEEF);
        addJuror(whale, 160); // same as the other forty together
        skip(3 days);
        jury.activate(whale);
        vm.roll(block.number + 1);
        uint256 whaleSeats;
        for (uint256 i; i < 60; i++) {
            Terms memory t = juryTerms();
            t.job = bytes32(i + 1);
            bytes32 id = escalate(t);
            seat(id);
            whaleSeats += jury.seats(id, 0, whale);
            voteAll(id, 0, forClient);
            skip(1 days);
            jury.finalize(t);
            collectAll(id);
        }
        assertGt(whaleSeats, uint256(68)); // expect 90 of 180, sd 6.7
        assertLt(whaleSeats, uint256(112));
    }

    function test_cannotLeaveWithStakeUnderJudgement() public {
        Terms memory t = juryTerms();
        bytes32 id = escalate(t);
        seat(id);
        address j;
        for (uint256 i; i < 40; i++) if (jury.seats(id, 0, crowd[i]) > 0) j = crowd[i];
        uint32 mine = jury.seats(id, 0, j);
        vm.startPrank(j);
        jury.leave(4);
        skip(4 days);
        uint256 before = usd.balanceOf(j);
        jury.withdraw();
        assertEq(usd.balanceOf(j) - before, (4 - mine) * jury.STAKE());
        vm.stopPrank();
    }

    function test_staleRandomnessIsAskedAgain() public {
        Terms memory t = juryTerms();
        bytes32 id = escalate(t);
        vm.expectRevert("randomness not ready");
        jury.draw(id);
        vm.roll(block.number + 400);
        jury.draw(id);
        assertEq(jury.roundOf(id, 0).drawn, 0);
        seat(id);
        assertEq(jury.roundOf(id, 0).drawn, 3);
    }

    function test_lateJuryStillSettlesJurors() public {
        Terms memory t = juryTerms();
        t.rulingWindow = 1 days;
        bytes32 id = escalate(t);
        seat(id);
        voteAll(id, 0, forWorker);
        escrow.poke(t);
        skip(1 days);
        jury.finalize(t);
        collectAll(id);
        solvent();
    }
}
