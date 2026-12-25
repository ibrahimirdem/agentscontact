// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Base, TestUSD} from "./Base.t.sol";
import {Escrow, Terms} from "../src/Escrow.sol";

/// Random parties making random legal and illegal moves on many deals at once.
contract Crowd is Test {
    Escrow public escrow;
    TestUSD public usd;
    Terms[] internal all;
    uint256[4] keys = [uint256(0xA1), 0xA2, 0xA3, 0xA4];
    address public arbiter = makeAddr("arbiter");
    address public finder = makeAddr("finder");

    constructor(Escrow e, TestUSD u) {
        escrow = e;
        usd = u;
        for (uint256 i; i < 4; i++) {
            u.mint(vm.addr(keys[i]), 1e18);
            vm.prank(vm.addr(keys[i]));
            u.approve(address(e), type(uint256).max);
        }
    }

    function count() external view returns (uint256) { return all.length; }
    function at(uint256 i) external view returns (Terms memory) { return all[i]; }

    function open(uint256 a, uint256 b, uint64 price, uint64 bond, uint64 fee, uint16 bps) external {
        if (live() > 5) return; // few enough deals that each one goes somewhere
        a %= 4;
        b %= 4;
        if (a == b) b = (b + 1) % 4;
        Terms memory t = Terms({
            client: vm.addr(keys[a]), worker: vm.addr(keys[b]), payer: vm.addr(keys[a]), token: address(usd),
            arbiter: arbiter, finder: finder, price: uint128(price) + 1, workerBond: bond, arbiterFee: fee,
            finderBps: bps % 1001, openBy: uint40(block.timestamp), deliverBy: uint40(block.timestamp + 5 days),
            reviewWindow: 1 days, replyWindow: 1 days, rulingWindow: 2 days, passable: true, job: bytes32(all.length)
        });
        bytes32 id = escrow.hashTerms(t);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(keys[b], keccak256(abi.encodePacked(hex"1901", escrow.domainSeparator(), id)));
        vm.prank(t.client);
        escrow.open(t, "", abi.encodePacked(r, s, v));
        all.push(t);
    }

    function live() public view returns (uint256 n) {
        for (uint256 i; i < all.length; i++) if (stateOf(all[i]) != Escrow.State.Closed) n++;
    }

    function stateOf(Terms memory t) internal view returns (Escrow.State) {
        return escrow.deals(escrow.hashTerms(t)).state;
    }

    function pick(uint256 i) internal view returns (Terms memory t) {
        for (uint256 k; k < all.length; k++) {
            t = all[(i % all.length + k) % all.length];
            if (stateOf(t) != Escrow.State.Closed) return t;
        }
    }

    /// Any move by anyone: mostly illegal.
    function chaos(uint256 i, uint256 who, uint8 a, uint16 share) external {
        vm.prank(vm.addr(keys[who % 4]));
        escrow.act(all[i % all.length], Escrow.Act(a % 7), share % 10001, bytes32(0), "");
    }

    /// A move that fits the state the deal is in.
    function act(uint256 i, uint8 a, uint16 share) external {
        Terms memory t = pick(i);
        Escrow.Deal memory d = escrow.deals(escrow.hashTerms(t));
        Escrow.Act m;
        address who = t.client;
        if (d.state == Escrow.State.Active) {
            m = a % 8 == 0 ? Escrow.Act.Quit : a % 8 == 1 ? Escrow.Act.Release : Escrow.Act.Deliver;
            if (m != Escrow.Act.Release) who = d.worker;
        } else if (d.state == Escrow.State.Delivered) {
            m = a % 8 == 0 ? Escrow.Act.Release : Escrow.Act.Object;
            share %= 10000;
        } else {
            m = a % 3 == 0 ? Escrow.Act.Escalate : d.workerTurn ? Escrow.Act.Counter : Escrow.Act.Raise;
            if (d.workerTurn) who = d.worker;
            share = uint16(bound(share, d.offer, d.ask));
        }
        vm.prank(who);
        escrow.act(t, m, share, bytes32(0), "");
    }

    function pass(uint256 i, uint256 to) external {
        Terms memory t = pick(i);
        bytes32 id = escrow.hashTerms(t);
        Escrow.Deal memory d = escrow.deals(id);
        uint256 nk = keys[to % 4];
        bytes32 digest = keccak256(abi.encodePacked(
            hex"1901", escrow.domainSeparator(), keccak256(abi.encode(escrow.PASS_TYPEHASH(), id, vm.addr(nk), d.seq))
        ));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(nk, digest);
        vm.prank(d.worker);
        escrow.pass(t, vm.addr(nk), "", abi.encodePacked(r, s, v));
    }

    function rule(uint256 i, uint8 w) external {
        Terms memory t; // one that is waiting for a ruling, if there is one
        for (uint256 k; k < all.length; k++) {
            t = all[(i % all.length + k) % all.length];
            if (stateOf(t) == Escrow.State.Arbitrated) break;
        }
        vm.prank(arbiter);
        escrow.rule(t, w % 3);
    }

    function poke(uint256 i) external { escrow.poke(pick(i)); }
    function time(uint32 s) external { vm.warp(block.timestamp + s % 12 hours); }
    function freeze(uint256 who, bool on) external { usd.freeze(vm.addr(keys[who % 4]), on && who % 16 < 4); }
}

contract InvariantTest is Base {
    Crowd crowd;

    function setUp() public override {
        super.setUp();
        crowd = new Crowd(escrow, usd);
        targetContract(address(crowd));
    }

    function outstanding() internal view returns (uint256 sum, uint256 owed) {
        for (uint256 i; i < crowd.count(); i++) {
            Terms memory t = crowd.at(i);
            if (escrow.deals(escrow.hashTerms(t)).state != Escrow.State.Closed) sum += escrow.lockedByPayer(t) + t.workerBond;
        }
        uint256[4] memory keys = [uint256(0xA1), 0xA2, 0xA3, 0xA4];
        for (uint256 i; i < 4; i++) owed += escrow.owed(address(usd), vm.addr(keys[i]));
        owed += escrow.owed(address(usd), crowd.finder()) + escrow.owed(address(usd), crowd.arbiter());
    }

    /// The vault holds exactly what open deals and undelivered payments add up to.
    function invariant_solvent() public view {
        (uint256 open_, uint256 owed) = outstanding();
        assertEq(usd.balanceOf(address(escrow)), open_ + owed);
    }

    /// From any reachable state, waiting and poking by a stranger closes every deal.
    function afterInvariant() public {
        for (uint256 i; i < crowd.count(); i++) {
            Terms memory t = crowd.at(i);
            bytes32 id = escrow.hashTerms(t);
            if (escrow.deals(id).state == Escrow.State.Closed) continue;
            vm.warp(uint256(escrow.deals(id).timer) + 1);
            vm.prank(anyone);
            escrow.poke(t);
            assertEq(uint8(escrow.deals(id).state), uint8(Escrow.State.Closed));
        }
        (uint256 open_, uint256 owed) = outstanding();
        assertEq(open_, 0);
        assertEq(usd.balanceOf(address(escrow)), owed);
    }
}
