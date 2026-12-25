// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Escrow, Terms} from "../src/Escrow.sol";

contract TestUSD is ERC20("Test USD", "tUSD") {
    mapping(address => bool) public frozen;

    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function freeze(address who, bool on) external { frozen[who] = on; }

    function _update(address from, address to, uint256 value) internal override {
        require(!frozen[to] && !frozen[from], "frozen");
        super._update(from, to, value);
    }
}

abstract contract Base is Test {
    Escrow escrow;
    TestUSD usd;
    uint256 constant CK = 0xC1;
    uint256 constant WK = 0xB2;
    uint256 constant NK = 0xD3;
    address client = vm.addr(CK);
    address worker = vm.addr(WK);
    address next = vm.addr(NK);
    address owner = makeAddr("owner");
    address arbiter = makeAddr("arbiter");
    address finder = makeAddr("finder");
    address anyone = makeAddr("anyone");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        escrow = new Escrow();
        usd = new TestUSD();
        address[4] memory who = [client, worker, next, owner];
        for (uint256 i; i < 4; i++) {
            usd.mint(who[i], 1e15);
            vm.prank(who[i]);
            usd.approve(address(escrow), type(uint256).max);
        }
    }

    function terms() internal view returns (Terms memory t) {
        t = Terms({
            client: client, worker: worker, payer: client, token: address(usd), arbiter: arbiter, finder: finder,
            price: 100e6, workerBond: 10e6, arbiterFee: 3e6, finderBps: 200,
            openBy: uint40(block.timestamp + 1 days), deliverBy: uint40(block.timestamp + 10 days),
            reviewWindow: 3 days, replyWindow: 2 days, rulingWindow: 30 days, passable: true, job: keccak256("job")
        });
    }

    function sign(uint256 key, bytes32 structHash) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", escrow.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function openDeal(Terms memory t) internal returns (bytes32 id) {
        id = escrow.hashTerms(t);
        bytes memory c = sign(CK, id);
        bytes memory w = sign(WK, id);
        vm.prank(anyone);
        escrow.open(t, c, w);
    }

    function move(address who, Terms memory t, Escrow.Act a, uint16 share) internal {
        vm.prank(who);
        escrow.act(t, a, share, bytes32(0), "");
    }
}
