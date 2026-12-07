// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {TournamentEscrow} from "../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB} from "./mocks/Mocks.sol";

/// @notice Platform fee at the planned 5 bps (0.05%): only buy-ins pay it, guaranteed prizes and refunds never do.
contract TournamentEscrowFeeTest is Test {
    TournamentEscrow escrow;
    MockBzB bzb;
    VeilCards cards;
    uint256 signerKey = 0xA11CE;
    address signer;
    address safe = address(0x5AFE);
    address creator = address(0xC0);
    address[] players;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerKey);
        bzb = new MockBzB();
        cards = new VeilCards();
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        escrow = new TournamentEscrow(address(bzb), signer, safe, allowed, 5, safe, 0);
        for (uint256 i = 0; i < 8; i++) {
            address p = address(uint160(0x1000 + i));
            players.push(p);
            vm.deal(p, 1_000 ether);
            bzb.mint(p, 1_000 ether);
        }
        vm.deal(creator, 1_000 ether);
        bzb.mint(creator, 1_000 ether);
    }

    function _cfg(address token, uint128 buyIn, uint128 guaranteed, uint16 maxPlayers, bool toPool, uint16[] memory split)
        internal
        view
        returns (TournamentEscrow.Config memory)
    {
        uint16 minP = split.length < 2 ? 2 : uint16(split.length);
        return TournamentEscrow.Config(token, buyIn, guaranteed, maxPlayers, minP, toPool, uint64(block.timestamp + 1 hours), 1 days, split);
    }

    function _one() internal pure returns (uint16[] memory s) {
        s = new uint16[](1);
        s[0] = 10_000;
    }

    function _top2() internal pure returns (uint16[] memory s) {
        s = new uint16[](2);
        s[0] = 7_000;
        s[1] = 3_000;
    }

    function _create(TournamentEscrow.Config memory c) internal returns (uint256 id) {
        vm.startPrank(creator);
        if (c.token != address(0)) bzb.approve(address(escrow), c.guaranteed);
        id = escrow.createTournament{value: c.token == address(0) ? c.guaranteed : 0}(
            c, new TournamentEscrow.CardPrize[](0), new TournamentEscrow.JoinerBonus[](0)
        );
        vm.stopPrank();
    }

    function _join(uint256 id, address token, uint256 n, uint256 buyIn) internal {
        for (uint256 i = 0; i < n; i++) {
            vm.startPrank(players[i]);
            if (token == address(0)) {
                escrow.join{value: buyIn}(id);
            } else {
                bzb.approve(address(escrow), buyIn);
                escrow.join(id);
            }
            vm.stopPrank();
        }
    }

    function _finalize(uint256 id, address[] memory w) internal {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, escrow.resultDigest(id, w));
        escrow.finalize(id, w, abi.encodePacked(r, s, v));
    }

    function _w(address a) internal pure returns (address[] memory w) {
        w = new address[](1);
        w[0] = a;
    }

    function test_fee5bps_takenOnlyFromBuyIns_notGuaranteed() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 10 ether, 4, true, _top2()));
        _join(id, address(0), 4, 1 ether);
        vm.warp(block.timestamp + 1 hours);
        address[] memory w = new address[](2);
        w[0] = players[0];
        w[1] = players[1];
        _finalize(id, w);
        uint256 fee = (4 ether * 5) / 10_000; // 0.002 POL, nothing from the 10 POL guarantee
        assertEq(escrow.feesAccrued(address(0)), fee);
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        assertEq(t.pool, 14 ether - fee);
        assertEq(escrow.shareOf(id, 0) + escrow.shareOf(id, 1), t.pool);
        vm.prank(players[0]);
        escrow.claim(id);
        vm.prank(players[1]);
        escrow.claim(id);
        uint256 before = safe.balance;
        vm.prank(safe);
        escrow.claimFees(address(0));
        assertEq(safe.balance - before, fee);
        assertEq(address(escrow).balance, 0);
    }

    function test_fee5bps_guaranteedOnlyFreeEntry_isFeeFree() public {
        uint256 id = _create(_cfg(address(bzb), 0, 50 ether, 4, true, _one()));
        _join(id, address(bzb), 3, 0);
        vm.warp(block.timestamp + 1 hours);
        _finalize(id, _w(players[2]));
        assertEq(escrow.feesAccrued(address(bzb)), 0);
        assertEq(escrow.shareOf(id, 0), 50 ether);
    }

    function test_fee5bps_roundsDownInPlayersFavour() public {
        // 2 x 999 wei = 1998 wei of buy-ins -> 0.999 wei fee -> 0.
        uint256 id = _create(_cfg(address(0), 999, 0, 4, true, _one()));
        _join(id, address(0), 2, 999);
        vm.warp(block.timestamp + 1 hours);
        _finalize(id, _w(players[0]));
        assertEq(escrow.feesAccrued(address(0)), 0);
        assertEq(escrow.shareOf(id, 0), 1998);
        // 2 x 1000 wei = 2000 wei -> exactly 1 wei.
        uint256 id2 = _create(_cfg(address(0), 1000, 0, 4, true, _one()));
        _join(id2, address(0), 2, 1000);
        vm.warp(block.timestamp + 1 hours);
        _finalize(id2, _w(players[1]));
        assertEq(escrow.feesAccrued(address(0)), 1);
        assertEq(escrow.shareOf(id2, 0), 1999);
    }

    function test_fee5bps_hostTakeIsNetOfFee() public {
        uint256 id = _create(_cfg(address(bzb), 10 ether, 25 ether, 8, false, _one()));
        _join(id, address(bzb), 8, 10 ether);
        vm.warp(block.timestamp + 1 hours);
        _finalize(id, _w(players[3]));
        uint256 fee = (80 ether * 5) / 10_000;
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        assertEq(t.hostTake, 80 ether - fee);
        assertEq(t.pool, 25 ether); // guarantee untouched
        assertEq(escrow.feesAccrued(address(bzb)), fee);
    }

    function test_refundsAreAlwaysFeeFree() public {
        // Underfilled at start.
        uint256 a = _create(_cfg(address(bzb), 3 ether, 7 ether, 8, true, _top2()));
        _join(a, address(bzb), 1, 3 ether);
        // Creator cancel before start.
        uint256 b = _create(_cfg(address(0), 2 ether, 1 ether, 4, true, _one()));
        _join(b, address(0), 3, 2 ether);
        vm.prank(creator);
        escrow.cancel(b);
        // No result inside the play window.
        uint256 c = _create(_cfg(address(0), 1 ether, 0, 4, true, _one()));
        _join(c, address(0), 2, 1 ether);
        vm.warp(block.timestamp + 1 hours + 1 days);
        uint256 z0 = bzb.balanceOf(players[0]);
        vm.prank(players[0]);
        escrow.refund(a);
        assertEq(bzb.balanceOf(players[0]) - z0, 3 ether);
        for (uint256 i = 0; i < 3; i++) {
            uint256 p0 = players[i].balance;
            vm.prank(players[i]);
            escrow.refund(b);
            assertEq(players[i].balance - p0, 2 ether);
        }
        for (uint256 i = 0; i < 2; i++) {
            uint256 p0 = players[i].balance;
            vm.prank(players[i]);
            escrow.refund(c);
            assertEq(players[i].balance - p0, 1 ether);
        }
        uint256 cz = bzb.balanceOf(creator);
        uint256 cp = creator.balance;
        vm.startPrank(creator);
        escrow.reclaim(a);
        escrow.reclaim(b);
        vm.stopPrank();
        assertEq(bzb.balanceOf(creator) - cz, 7 ether);
        assertEq(creator.balance - cp, 1 ether);
        assertEq(escrow.feesAccrued(address(0)), 0);
        assertEq(escrow.feesAccrued(address(bzb)), 0);
        assertEq(address(escrow).balance, 0);
        assertEq(bzb.balanceOf(address(escrow)), 0);
    }

    function test_onlyFeeRecipientClaims() public {
        vm.expectRevert(TournamentEscrow.NotCreator.selector);
        escrow.claimFees(address(0));
        vm.prank(safe);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claimFees(address(0));
    }

    function test_feeConfigBounds() public {
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        new TournamentEscrow(address(bzb), signer, safe, allowed, 500, safe, 0); // 5% cap ok
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        new TournamentEscrow(address(bzb), signer, safe, allowed, 501, safe, 0);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        new TournamentEscrow(address(bzb), signer, safe, allowed, 5, address(0), 0);
    }

    function testFuzz_feeConservation(uint96 buyIn, uint96 guaranteed, uint8 joinedRaw, uint16 feeRaw, bool toPool) public {
        uint16 feeBps = uint16(bound(feeRaw, 0, 500));
        uint256 joined = bound(joinedRaw, 2, 8);
        buyIn = uint96(bound(buyIn, 1, 10 ether));
        guaranteed = uint96(bound(guaranteed, toPool ? 0 : uint256(buyIn) * 2, 100 ether)); // host-take floor: buyIn * minPlayers (2)
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        escrow = new TournamentEscrow(address(bzb), signer, safe, allowed, feeBps, safe, 0);
        uint256 id = _create(_cfg(address(0), buyIn, guaranteed, 8, toPool, _top2()));
        _join(id, address(0), joined, buyIn);
        vm.warp(block.timestamp + 1 hours);
        address[] memory w = new address[](2);
        w[0] = players[1];
        w[1] = players[0];
        _finalize(id, w);
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        uint256 buyIns = uint256(buyIn) * joined;
        uint256 fee = escrow.feesAccrued(address(0));
        assertEq(fee, (buyIns * feeBps) / 10_000);
        assertEq(uint256(t.pool) + t.hostTake + fee, uint256(guaranteed) + buyIns, "conservation");
        assertGe(t.pool, guaranteed, "guarantee is never charged");
        assertEq(escrow.shareOf(id, 0) + escrow.shareOf(id, 1), t.pool, "shares sum to pool");
    }
}
