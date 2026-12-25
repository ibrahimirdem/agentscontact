// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Base, TestUSD} from "./Base.t.sol";
import {Escrow, Terms} from "../src/Escrow.sol";

contract EscrowTest is Base {
    uint256 constant START = 1e15;

    function gain(address who) internal view returns (int256) {
        return int256(usd.balanceOf(who)) - (who == finder || who == arbiter ? int256(0) : int256(START));
    }

    function test_happyPath_workerGetsExactlyThePrice() public {
        Terms memory t = terms();
        openDeal(t);
        assertEq(usd.balanceOf(address(escrow)), 100e6 + 2e6 + 3e6 + 10e6);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Release, 0);
        assertEq(gain(worker), 100e6);
        assertEq(gain(client), -102e6);
        assertEq(gain(finder), 2e6);
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_silentClientPaysTheWorker() public {
        Terms memory t = terms();
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        vm.expectRevert("deadline not reached");
        escrow.poke(t);
        skip(3 days + 1);
        vm.prank(anyone);
        escrow.poke(t);
        assertEq(gain(worker), 100e6);
    }

    function test_silentWorkerReturnsTheMoneyAndTheBond() public {
        Terms memory t = terms();
        openDeal(t);
        skip(10 days + 1);
        vm.expectRevert("deadline passed: call poke()");
        move(worker, t, Escrow.Act.Deliver, 0);
        escrow.poke(t);
        assertEq(gain(client), 10e6);
        assertEq(gain(worker), -10e6);
    }

    function test_quittingEarlyIsCheap() public {
        Terms memory t = terms();
        openDeal(t);
        skip(1 days);
        move(worker, t, Escrow.Act.Quit, 0);
        assertEq(gain(worker), -1e6); // a tenth of the time, a tenth of the bond
        assertEq(gain(client), 1e6);
    }

    function test_proposalsMeet() public {
        Terms memory t = terms();
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, 4000);
        move(worker, t, Escrow.Act.Counter, 8000);
        move(client, t, Escrow.Act.Raise, 6000);
        vm.expectRevert("not your turn");
        move(client, t, Escrow.Act.Raise, 7000);
        move(worker, t, Escrow.Act.Counter, 5000); // below the standing 60%: takes the 60%
        assertEq(gain(worker), 60e6);
        assertEq(escrow.deals(escrow.hashTerms(t)).share, 6000);
        assertEq(gain(finder), 1.2e6);
        assertEq(gain(client), -61.2e6);
    }

    function test_disputeSilenceAcceptsTheOtherSide() public {
        Terms memory t = terms();
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, 3000);
        uint256 snap = vm.snapshotState();
        skip(2 days + 1);
        escrow.poke(t);
        assertEq(gain(worker), 30e6);
        vm.revertToState(snap);
        move(worker, t, Escrow.Act.Counter, 9000);
        skip(2 days + 1);
        escrow.poke(t);
        assertEq(gain(worker), 90e6);
    }

    function test_loserPaysTheArbiter() public {
        Terms memory t = terms();
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, 5000);
        move(worker, t, Escrow.Act.Escalate, 9000);
        vm.expectRevert("only the arbiter in the terms");
        escrow.rule(t, 1);
        uint256 snap = vm.snapshotState();
        vm.prank(arbiter);
        escrow.rule(t, 1);
        assertEq(gain(worker), 50e6 - 3e6);
        assertEq(gain(client), -51e6);
        assertEq(gain(arbiter), 3e6);
        vm.revertToState(snap);
        vm.prank(arbiter);
        escrow.rule(t, 2);
        assertEq(gain(worker), 90e6);
        assertEq(gain(client), -(91.8e6 + 3e6));
        vm.revertToState(snap);
        skip(30 days + 1);
        escrow.poke(t); // arbiter vanished: midpoint, and it earns nothing
        assertEq(gain(worker), 70e6);
        assertEq(gain(arbiter), 0);
    }

    function test_passingTheJob() public {
        Terms memory t = terms();
        bytes32 id = openDeal(t);
        bytes32 h = keccak256(abi.encode(escrow.PASS_TYPEHASH(), id, next, uint32(0)));
        bytes memory a = sign(WK, h);
        bytes memory b = sign(NK, h);
        escrow.pass(t, next, a, b);
        assertEq(gain(worker), 0);
        vm.expectRevert("not signed by the party whose move this is");
        move(worker, t, Escrow.Act.Deliver, 0);
        move(next, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Release, 0);
        assertEq(gain(next), 100e6);
        assertEq(gain(worker), 0);
    }

    function test_mandateBoundsWhatAnAgentCanSpend() public {
        Terms memory t = terms();
        t.payer = owner;
        bytes32 id = escrow.hashTerms(t);
        bytes memory c = sign(CK, id);
        bytes memory w = sign(WK, id);
        vm.expectRevert("mandate missing or expired");
        escrow.open(t, c, w);
        vm.prank(owner);
        escrow.grant(client, address(usd), 50e6, 1000e6, uint40(block.timestamp + 30 days));
        vm.expectRevert("above the mandate's per-deal limit");
        escrow.open(t, c, w);
        vm.prank(owner);
        escrow.grant(client, address(usd), 200e6, 104e6, uint40(block.timestamp + 30 days));
        vm.expectRevert("above the mandate's remaining budget");
        escrow.open(t, c, w);
        vm.prank(owner);
        escrow.grant(client, address(usd), 200e6, 150e6, uint40(block.timestamp + 30 days));
        escrow.open(t, c, w);
        (, uint128 left,) = escrow.mandates(owner, client, address(usd));
        assertEq(left, 45e6);
        assertEq(gain(client), 0); // the agent never touched the money
        // Revoking stops new deals, not the promise already made to the worker.
        vm.prank(owner);
        escrow.revoke(client, address(usd));
        move(worker, t, Escrow.Act.Deliver, 0);
        skip(4 days);
        escrow.poke(t);
        assertEq(gain(worker), 100e6);
        assertEq(gain(owner), -102e6);
        t.job = keccak256("another");
        bytes32 id2 = escrow.hashTerms(t);
        c = sign(CK, id2);
        w = sign(WK, id2);
        vm.warp(t.openBy);
        vm.expectRevert("mandate missing or expired");
        escrow.open(t, c, w);
    }

    function test_relayedMoveCannotBeReplayedOrForged() public {
        Terms memory t = terms();
        bytes32 id = openDeal(t);
        bytes32 proof = keccak256("work");
        bytes memory s = sign(WK, keccak256(abi.encode(escrow.ACTION_TYPEHASH(), id, uint8(0), uint16(0), proof, uint32(0))));
        vm.startPrank(anyone);
        vm.expectRevert("not signed by the party whose move this is");
        escrow.act(t, Escrow.Act.Deliver, 0, keccak256("other"), s);
        escrow.act(t, Escrow.Act.Deliver, 0, proof, s);
        vm.expectRevert("not signed by the party whose move this is");
        escrow.act(t, Escrow.Act.Deliver, 0, proof, s);
        vm.stopPrank();
        assertEq(escrow.deals(id).deliverable, proof);
    }

    function test_frozenWorkerCannotBlockTheClient() public {
        Terms memory t = terms();
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        usd.freeze(worker, true);
        move(client, t, Escrow.Act.Release, 0);
        assertEq(escrow.owed(address(usd), worker), 110e6);
        usd.freeze(worker, false);
        vm.prank(worker);
        escrow.withdraw(address(usd), worker);
        assertEq(gain(worker), 100e6);
    }

    function test_voidedOfferCannotBeOpened() public {
        Terms memory t = terms();
        bytes32 id = escrow.hashTerms(t);
        vm.prank(worker);
        escrow.void(t);
        bytes memory c = sign(CK, id);
        bytes memory w = sign(WK, id);
        vm.expectRevert("deal already opened or voided");
        escrow.open(t, c, w);
    }

    function test_changedTermsAreUnknown() public {
        Terms memory t = terms();
        openDeal(t);
        t.price = 1;
        vm.expectRevert("unknown deal: terms do not match any open deal");
        move(client, t, Escrow.Act.Release, 0);
    }

    /// Money in == money out, for every split and every kind of ending.
    function testFuzz_conservation(uint96 price, uint96 bond, uint96 fee, uint16 bps, uint16 offer, uint16 ask, uint8 winner) public {
        Terms memory t = terms();
        t.price = uint128(bound(price, 1, 1e14));
        t.workerBond = uint128(bound(bond, 0, 1e14));
        t.arbiterFee = uint128(bound(fee, 0, 1e14));
        t.finderBps = uint16(bound(bps, 0, 1000));
        offer = uint16(bound(offer, 0, 9998));
        ask = uint16(bound(ask, offer + 1, 10000));
        winner = uint8(bound(winner, 0, 2));
        openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, offer);
        move(worker, t, Escrow.Act.Escalate, ask);
        vm.prank(arbiter);
        escrow.rule(t, winner);
        assertEq(usd.balanceOf(address(escrow)), 0);
        assertEq(gain(client) + gain(worker) + gain(finder) + gain(arbiter), 0);
        assertGe(gain(worker), -int256(uint256(t.workerBond))); // can lose the bond, never more
        assertGe(gain(client), -int256(escrow.lockedByPayer(t)));
        if (winner == 2) assertEq(gain(worker), int256(uint256(t.price) * ask / 10000));
    }

    /// Negotiation always ends: each step closes at least 1% of the gap.
    function testFuzz_negotiationTerminates(uint256 seed) public {
        Terms memory t = terms();
        bytes32 id = openDeal(t);
        move(worker, t, Escrow.Act.Deliver, 0);
        move(client, t, Escrow.Act.Object, uint16(seed % 10000));
        uint256 steps;
        while (escrow.deals(id).state == Escrow.State.Disputed) {
            Escrow.Deal memory d = escrow.deals(id);
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 step = 100 + seed % 50;
            if (d.workerTurn) move(worker, t, Escrow.Act.Counter, uint16(d.ask > step ? d.ask - step : 0));
            else move(client, t, Escrow.Act.Raise, uint16(d.offer + step > 10000 ? 10000 : d.offer + step));
            assertLe(++steps, 101);
        }
        assertEq(uint8(escrow.deals(id).state), uint8(Escrow.State.Closed));
    }
}
