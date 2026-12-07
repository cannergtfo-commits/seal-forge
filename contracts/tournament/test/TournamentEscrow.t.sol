// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {TournamentEscrow} from "../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB, FeeToken, Reenterer, IEscrowLike, CardReenterer} from "./mocks/Mocks.sol";

contract TournamentEscrowTest is Test {
    TournamentEscrow escrow;
    MockBzB bzb;
    VeilCards cards;

    uint256 signerKey = 0xA11CE;
    address signer;
    address owner = address(0x0A);
    address creator = address(0xC0);
    address[] players;

    uint64 constant DAY = 1 days;

    function setUp() public {
        vm.warp(1_800_000_000);
        signer = vm.addr(signerKey);
        bzb = new MockBzB();
        cards = new VeilCards();
        // Bind two card ids and let this test mint them (the real deploy mints only from packs).
        cards.seal(1, 1, 1, keccak256("a"), "ipfs://bafybeigdyrztm2mreqzh4ogxlc5gv3hm7y7hz3jb4uahlhj3d3kxolkeqa/1.json");
        cards.seal(2, 2, 2, keccak256("b"), "ipfs://bafybeigdyrztm2mreqzh4ogxlc5gv3hm7y7hz3jb4uahlhj3d3kxolkeqa/2.json");
        cards.setMinter(address(this));
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        escrow = new TournamentEscrow(address(bzb), signer, owner, allowed, 0, address(0), 0);
        for (uint256 i = 0; i < 8; i++) {
            address p = address(uint160(0x1000 + i));
            players.push(p);
            vm.deal(p, 100 ether);
            bzb.mint(p, 1_000 ether);
        }
        vm.deal(creator, 100 ether);
        bzb.mint(creator, 1_000 ether);
        cards.mint(creator, 1, 10);
        cards.mint(creator, 2, 40);
    }

    /* ---------------------------------------------------------------- helpers */

    function _split(uint16 a) internal pure returns (uint16[] memory s) {
        s = new uint16[](1);
        s[0] = a;
    }

    function _split2(uint16 a, uint16 b) internal pure returns (uint16[] memory s) {
        s = new uint16[](2);
        s[0] = a;
        s[1] = b;
    }

    function _cfg(address token, uint128 buyIn, uint128 guaranteed, uint16 maxPlayers, uint16 minPlayers, bool toPool, uint16[] memory split)
        internal
        view
        returns (TournamentEscrow.Config memory c)
    {
        c = TournamentEscrow.Config({
            token: token,
            buyIn: buyIn,
            guaranteed: guaranteed,
            maxPlayers: maxPlayers,
            minPlayers: minPlayers,
            buyInsToPool: toPool,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 2 * DAY,
            splitBps: split
        });
    }

    function _noCards() internal pure returns (TournamentEscrow.CardPrize[] memory c) {
        c = new TournamentEscrow.CardPrize[](0);
    }

    function _noBonus() internal pure returns (TournamentEscrow.JoinerBonus[] memory b) {
        b = new TournamentEscrow.JoinerBonus[](0);
    }

    function _create(TournamentEscrow.Config memory c, uint256 value) internal returns (uint256 id) {
        vm.prank(creator);
        id = escrow.createTournament{value: value}(c, _noCards(), _noBonus());
    }

    function _joinPol(uint256 id, uint256 n, uint256 buyIn) internal {
        for (uint256 i = 0; i < n; i++) {
            vm.prank(players[i]);
            escrow.join{value: buyIn}(id);
        }
    }

    function _joinBzb(uint256 id, uint256 n, uint256 buyIn) internal {
        for (uint256 i = 0; i < n; i++) {
            vm.startPrank(players[i]);
            bzb.approve(address(escrow), buyIn);
            escrow.join(id);
            vm.stopPrank();
        }
    }

    function _sign(uint256 key, uint256 id, address[] memory winners) internal view returns (bytes memory) {
        bytes32 digest = escrow.resultDigest(id, winners);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _cancelSig(uint256 key, uint256 id) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(escrow.CANCEL_TYPEHASH(), id));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("SealForgeTournaments"),
                keccak256("1"),
                block.chainid,
                address(escrow)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _w1(address a) internal pure returns (address[] memory w) {
        w = new address[](1);
        w[0] = a;
    }

    function _w2(address a, address b) internal pure returns (address[] memory w) {
        w = new address[](2);
        w[0] = a;
        w[1] = b;
    }

    function _start() internal {
        vm.warp(block.timestamp + 1 hours);
    }

    /* ---------------------------------------------------------------- happy paths */

    function test_nativeBuyInsPool_fullBracket_splitAndClaim() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split2(7_000, 3_000)), 0);
        _joinPol(id, 4, 1 ether);
        assertEq(address(escrow).balance, 4 ether);
        _start();
        address[] memory w = _w2(players[2], players[0]);
        escrow.finalize(id, w, _sign(signerKey, id, w));

        uint256 before2 = players[2].balance;
        vm.prank(players[2]);
        escrow.claim(id);
        assertEq(players[2].balance - before2, 2.8 ether);

        uint256 before0 = players[0].balance;
        vm.prank(players[0]);
        escrow.claim(id);
        assertEq(players[0].balance - before0, 1.2 ether);
        assertEq(address(escrow).balance, 0);
    }

    function test_doubleClaimReverts() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        address[] memory w = _w1(players[1]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
        vm.startPrank(players[1]);
        escrow.claim(id);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claim(id);
        vm.stopPrank();
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claim(id);
    }

    function test_bzb_guaranteedPlusBuyIns() public {
        TournamentEscrow.Config memory c = _cfg(address(bzb), 5 ether, 50 ether, 8, 2, true, _split2(6_000, 4_000));
        vm.startPrank(creator);
        bzb.approve(address(escrow), 50 ether);
        uint256 id = escrow.createTournament(c, _noCards(), _noBonus());
        vm.stopPrank();
        _joinBzb(id, 5, 5 ether); // 5 of 8 seats: the bracket uses byes, the escrow does not care
        assertEq(bzb.balanceOf(address(escrow)), 75 ether);
        _start();
        address[] memory w = _w2(players[4], players[3]);
        bytes memory sig = _sign(signerKey, id, w);
        vm.prank(players[4]);
        escrow.finalizeAndClaim(id, w, sig);
        assertEq(bzb.balanceOf(players[4]), 1_000 ether - 5 ether + 45 ether);
        vm.prank(players[3]);
        escrow.claim(id);
        assertEq(bzb.balanceOf(players[3]), 1_000 ether - 5 ether + 30 ether);
        assertEq(bzb.balanceOf(address(escrow)), 0);
    }

    function test_bzb_guaranteedOnly_buyInsToHost() public {
        TournamentEscrow.Config memory c = _cfg(address(bzb), 2 ether, 20 ether, 4, 2, false, _split(10_000));
        vm.startPrank(creator);
        bzb.approve(address(escrow), 20 ether);
        uint256 id = escrow.createTournament(c, _noCards(), _noBonus());
        vm.stopPrank();
        _joinBzb(id, 3, 2 ether);
        _start();
        address[] memory w = _w1(players[0]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
        vm.prank(players[0]);
        escrow.claim(id);
        assertEq(bzb.balanceOf(players[0]), 1_000 ether - 2 ether + 20 ether);
        uint256 hostBefore = bzb.balanceOf(creator);
        vm.prank(creator);
        escrow.claimHost(id);
        assertEq(bzb.balanceOf(creator) - hostBefore, 6 ether);
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.AlreadyDone.selector);
        escrow.claimHost(id);
        assertEq(bzb.balanceOf(address(escrow)), 0);
    }

    function test_freeEntry_guaranteedPolPool() public {
        uint256 id = _create(_cfg(address(0), 0, 3 ether, 4, 2, true, _split(10_000)), 3 ether);
        _joinPol(id, 2, 0);
        _start();
        address[] memory w = _w1(players[1]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
        uint256 before = players[1].balance;
        vm.prank(players[1]);
        escrow.claim(id);
        assertEq(players[1].balance - before, 3 ether);
    }

    /* ---------------------------------------------------------------- cards */

    function test_cardPrizes_andJoinerBonus() public {
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split2(7_000, 3_000));
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](2);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 2, place: 0});
        prizes[1] = TournamentEscrow.CardPrize({nft: address(cards), id: 2, amount: 1, place: 1});
        TournamentEscrow.JoinerBonus[] memory bonus = new TournamentEscrow.JoinerBonus[](1);
        bonus[0] = TournamentEscrow.JoinerBonus({nft: address(cards), id: 2, amountEach: 1});
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        uint256 id = escrow.createTournament(c, prizes, bonus);
        vm.stopPrank();
        assertEq(cards.balanceOf(address(escrow), 1), 2);
        assertEq(cards.balanceOf(address(escrow), 2), 1 + 4);

        _joinPol(id, 3, 1 ether);
        _start();
        address[] memory w = _w2(players[0], players[1]);
        escrow.finalize(id, w, _sign(signerKey, id, w));

        vm.prank(players[0]);
        escrow.claim(id);
        assertEq(cards.balanceOf(players[0], 1), 2);
        vm.prank(players[1]);
        escrow.claim(id);
        assertEq(cards.balanceOf(players[1], 2), 1);

        for (uint256 i = 0; i < 3; i++) {
            vm.prank(players[i]);
            escrow.claimJoinerBonus(id);
        }
        assertEq(cards.balanceOf(players[2], 2), 1);
        vm.prank(players[2]);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claimJoinerBonus(id);
        vm.prank(players[5]);
        vm.expectRevert(TournamentEscrow.NotEntrant.selector);
        escrow.claimJoinerBonus(id);

        uint256 before = cards.balanceOf(creator, 2);
        vm.prank(creator);
        escrow.claimHost(id); // one empty seat -> one bonus card back
        assertEq(cards.balanceOf(creator, 2) - before, 1);
        assertEq(cards.balanceOf(address(escrow), 1), 0);
        assertEq(cards.balanceOf(address(escrow), 2), 0);
        assertEq(address(escrow).balance, 0);
    }

    function test_cardsOnly_tournament_reclaimWhenUnderfilled() public {
        TournamentEscrow.Config memory c = _cfg(address(0), 0, 0, 4, 2, true, _split(10_000));
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 3, place: 0});
        TournamentEscrow.JoinerBonus[] memory bonus = new TournamentEscrow.JoinerBonus[](1);
        bonus[0] = TournamentEscrow.JoinerBonus({nft: address(cards), id: 2, amountEach: 2});
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        uint256 id = escrow.createTournament(c, prizes, bonus);
        vm.stopPrank();
        _joinPol(id, 1, 0);
        _start();
        assertTrue(escrow.isRefundable(id));
        vm.prank(creator);
        escrow.reclaim(id);
        assertEq(cards.balanceOf(creator, 1), 10);
        assertEq(cards.balanceOf(creator, 2), 40);
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.AlreadyDone.selector);
        escrow.reclaim(id);
    }

    function test_unknownCardContractRejected() public {
        VeilCards other = new VeilCards();
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(other), id: 1, amount: 1, place: 0});
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, prizes, _noBonus());
    }

    function test_unsolicitedCardTransferRejected() public {
        vm.prank(creator);
        vm.expectRevert(VeilCards.Bad.selector);
        cards.safeTransferFrom(creator, address(escrow), 1, 1, "");
    }

    function test_cardPlaceOutOfRangeRejected() public {
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 1, place: 1});
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, prizes, _noBonus());
    }

    /* ---------------------------------------------------------------- refunds / cancel */

    function test_underfilledRefund_native() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 2 ether, 8, 3, true, _split(10_000)), 2 ether);
        _joinPol(id, 2, 1 ether);
        assertFalse(escrow.isRefundable(id));
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.NotRefundable.selector);
        escrow.refund(id);
        _start();
        assertTrue(escrow.isRefundable(id));
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(signerKey, id, w);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, w, sig);
        for (uint256 i = 0; i < 2; i++) {
            uint256 before = players[i].balance;
            vm.prank(players[i]);
            escrow.refund(id);
            assertEq(players[i].balance - before, 1 ether);
        }
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.AlreadyDone.selector);
        escrow.refund(id);
        vm.prank(players[5]);
        vm.expectRevert(TournamentEscrow.NotEntrant.selector);
        escrow.refund(id);
        uint256 cb = creator.balance;
        vm.prank(creator);
        escrow.reclaim(id);
        assertEq(creator.balance - cb, 2 ether);
        assertEq(address(escrow).balance, 0);
    }

    function test_creatorCancelBeforeStart_refunds_bzb() public {
        TournamentEscrow.Config memory c = _cfg(address(bzb), 3 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        uint256 id = escrow.createTournament(c, _noCards(), _noBonus());
        _joinBzb(id, 2, 3 ether);
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.NotCreator.selector);
        escrow.cancel(id);
        vm.prank(creator);
        escrow.cancel(id);
        vm.prank(players[3]);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.join(id);
        vm.prank(players[1]);
        escrow.refund(id);
        assertEq(bzb.balanceOf(players[1]), 1_000 ether);
    }

    function test_creatorCannotCancelAfterStart() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.JoinClosed.selector);
        escrow.cancel(id);
    }

    function test_signerCancel_refunds() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        bytes memory bad = _cancelSig(0xBAD, id);
        bytes memory good = _cancelSig(signerKey, id);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.cancelWithSignature(id, bad);
        escrow.cancelWithSignature(id, good);
        vm.prank(players[0]);
        escrow.refund(id);
    }

    function test_expiredWindow_refundsAndNoFinalize() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        vm.warp(block.timestamp + 1 hours + 2 * DAY);
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(signerKey, id, w);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, w, sig);
        assertTrue(escrow.isRefundable(id));
        vm.prank(players[1]);
        escrow.refund(id);
    }

    function test_noRefundAfterFinalize() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        address[] memory w = _w1(players[0]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
        vm.warp(block.timestamp + 10 * DAY);
        assertFalse(escrow.isRefundable(id));
        vm.prank(players[1]);
        vm.expectRevert(TournamentEscrow.NotRefundable.selector);
        escrow.refund(id);
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.NotRefundable.selector);
        escrow.reclaim(id);
    }

    /* ---------------------------------------------------------------- bad results */

    function test_badSignature_wrongSigner() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(0xBEEF, id, w);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, w, sig);
    }

    function test_badSignature_otherTournamentOrWinners() public {
        uint256 a = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        uint256 b = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(a, 2, 1 ether);
        _joinPol(b, 2, 1 ether);
        _start();
        bytes memory sigA = _sign(signerKey, a, _w1(players[0]));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(b, _w1(players[0]), sigA); // replay across tournaments
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(a, _w1(players[1]), sigA); // winners swapped
        bytes memory junk = hex"1234";
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(a, _w1(players[0]), junk);
    }

    function test_badSignature_otherChainOrContract() public {
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        TournamentEscrow twin = new TournamentEscrow(address(bzb), signer, owner, allowed, 0, address(0), 0);
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        vm.prank(creator);
        uint256 twinId = twin.createTournament(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), _noCards(), _noBonus());
        assertEq(twinId, id);
        _joinPol(id, 2, 1 ether);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            twin.join{value: 1 ether}(twinId);
        }
        _start();
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(signerKey, id, w);
        // Same signer, same id, same winners, different contract: rejected.
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        twin.finalize(twinId, w, sig);
        // Same contract on another chain id: rejected.
        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, w, sig);
        vm.chainId(chain);
        escrow.finalize(id, w, sig);
    }

    function test_badResult_nonEntrant_duplicate_length() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split2(5_000, 5_000)), 0);
        _joinPol(id, 3, 1 ether);
        _start();
        address[] memory outsider = _w2(players[0], players[6]);
        bytes memory s1 = _sign(signerKey, id, outsider);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, outsider, s1);
        address[] memory dup = _w2(players[0], players[0]);
        bytes memory s2 = _sign(signerKey, id, dup);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, dup, s2);
        address[] memory short = _w1(players[0]);
        bytes memory s3 = _sign(signerKey, id, short);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, short, s3);
    }

    function test_cannotFinalizeBeforeStartOrTwice() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(signerKey, id, w);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, w, sig);
        _start();
        escrow.finalize(id, w, sig);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.finalize(id, w, sig);
    }

    /* ---------------------------------------------------------------- join rules */

    function test_joinRules() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 2, 2, true, _split(10_000)), 0);
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.BadValue.selector);
        escrow.join{value: 0.5 ether}(id);
        _joinPol(id, 1, 1 ether);
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.AlreadyJoined.selector);
        escrow.join{value: 1 ether}(id);
        vm.prank(players[1]);
        escrow.join{value: 1 ether}(id);
        vm.prank(players[2]);
        vm.expectRevert(TournamentEscrow.Full.selector);
        escrow.join{value: 1 ether}(id);

        uint256 late = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _start();
        vm.prank(players[3]);
        vm.expectRevert(TournamentEscrow.JoinClosed.selector);
        escrow.join{value: 1 ether}(late);
        vm.prank(players[3]);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.join{value: 1 ether}(999);
    }

    function test_bzbJoinRejectsValue() public {
        TournamentEscrow.Config memory c = _cfg(address(bzb), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        uint256 id = escrow.createTournament(c, _noCards(), _noBonus());
        vm.startPrank(players[0]);
        bzb.approve(address(escrow), 1 ether);
        vm.expectRevert(TournamentEscrow.BadValue.selector);
        escrow.join{value: 1}(id);
        vm.stopPrank();
    }

    function test_configValidation() public {
        TournamentEscrow.Config memory c = _cfg(address(0xBAD), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.startPrank(creator);
        vm.expectRevert(TournamentEscrow.BadToken.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split2(5_000, 4_000));
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 1 ether, 0, 65, 2, true, _split(10_000));
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 1 ether, 0, 4, 1, true, _split(10_000));
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 0, 0, 4, 2, true, _split(10_000));
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus()); // nothing escrowed
        c = _cfg(address(0), 1 ether, 0, 4, 2, false, _split(10_000));
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus()); // buy-ins to host but no prize
        c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        c.startTime = uint64(block.timestamp);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        c.playWindow = 10 minutes;
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        c = _cfg(address(0), 1 ether, 1 ether, 4, 2, true, _split(10_000));
        vm.expectRevert(TournamentEscrow.BadValue.selector);
        escrow.createTournament{value: 0.5 ether}(c, _noCards(), _noBonus());
        vm.stopPrank();
    }

    /* ---------------------------------------------------------------- admin */

    function test_signerRotation_retiresOld() public {
        uint256 newKey = 0xB0B;
        address next = vm.addr(newKey);
        vm.prank(creator);
        vm.expectRevert();
        escrow.setResultsSigner(next);
        vm.prank(owner);
        escrow.setResultsSigner(next);
        vm.prank(owner);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.setResultsSigner(signer); // A -> B -> A blocked

        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        address[] memory w = _w1(players[0]);
        bytes memory oldSig = _sign(signerKey, id, w);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, w, oldSig);
        escrow.finalize(id, w, _sign(newKey, id, w));
    }

    function test_pauseOnlyBlocksCreation() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        vm.prank(owner);
        escrow.setCreationPaused(true);
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.Paused.selector);
        escrow.createTournament(c, _noCards(), _noBonus());
        _joinPol(id, 2, 1 ether); // existing tournaments keep working
        _start();
        address[] memory w = _w1(players[1]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
        vm.prank(players[1]);
        escrow.claim(id);
    }

    function test_renounceBlocked() public {
        vm.prank(owner);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.renounceOwnership();
    }

    function test_platformFee() public {
        address treasury = address(0x7EA);
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        TournamentEscrow fe = new TournamentEscrow(address(bzb), signer, owner, allowed, 250, treasury, 0);
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000));
        vm.prank(creator);
        uint256 id = fe.createTournament(c, _noCards(), _noBonus());
        for (uint256 i = 0; i < 4; i++) {
            vm.prank(players[i]);
            fe.join{value: 1 ether}(id);
        }
        _start();
        address[] memory w = _w1(players[0]);
        bytes32 digest = fe.resultDigest(id, w);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
        fe.finalize(id, w, abi.encodePacked(r, s, v));
        uint256 before = players[0].balance;
        vm.prank(players[0]);
        fe.claim(id);
        assertEq(players[0].balance - before, 3.9 ether);
        vm.prank(treasury);
        fe.claimFees(address(0));
        assertEq(treasury.balance, 0.1 ether);
        assertEq(address(fe).balance, 0);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        new TournamentEscrow(address(bzb), signer, owner, allowed, 501, treasury, 0);
    }

    function test_feeOnTransferTokenRejected() public {
        FeeToken fot = new FeeToken();
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        TournamentEscrow fe = new TournamentEscrow(address(fot), signer, owner, allowed, 0, address(0), 0);
        fot.mint(creator, 100 ether);
        TournamentEscrow.Config memory c = _cfg(address(fot), 1 ether, 10 ether, 4, 2, true, _split(10_000));
        vm.startPrank(creator);
        fot.approve(address(fe), 10 ether);
        vm.expectRevert(TournamentEscrow.BadToken.selector);
        fe.createTournament(c, _noCards(), _noBonus());
        vm.stopPrank();
    }

    /* ---------------------------------------------------------------- adversarial */

    function test_reentrantWinnerCannotDoubleClaim() public {
        Reenterer bad = new Reenterer(IEscrowLike(address(escrow)));
        vm.deal(address(bad), 0);
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        bad.joinT{value: 1 ether}(id);
        _joinPol(id, 1, 1 ether);
        _start();
        address[] memory w = _w1(address(bad));
        escrow.finalize(id, w, _sign(signerKey, id, w));
        vm.expectRevert(TournamentEscrow.TransferFailed.selector);
        bad.claimT(id);
        assertEq(address(escrow).balance, 2 ether);
        assertFalse(escrow.placeClaimed(id, 0));
    }

    /* ---------------------------------------------------------------- security review */

    function test_timestampEdges() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        vm.warp(t.startTime - 1);
        _joinPol(id, 2, 1 ether); // last second is still open
        address[] memory early = _w1(players[0]);
        bytes memory earlySig = _sign(signerKey, id, early);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, early, earlySig); // not before start
        vm.warp(t.startTime);
        vm.prank(players[2]);
        vm.expectRevert(TournamentEscrow.JoinClosed.selector);
        escrow.join{value: 1 ether}(id);
        assertFalse(escrow.isRefundable(id));
        vm.warp(uint256(t.startTime) + t.playWindow); // window closed: refunds, no result
        assertTrue(escrow.isRefundable(id));
        address[] memory w = _w1(players[0]);
        bytes memory sig = _sign(signerKey, id, w);
        vm.expectRevert(TournamentEscrow.BadResult.selector);
        escrow.finalize(id, w, sig);
        vm.warp(uint256(t.startTime) + t.playWindow - 1); // one second earlier the result still lands
        escrow.finalize(id, w, sig);
        assertFalse(escrow.isRefundable(id));
    }

    function test_cancelSignature_scopedToTournamentAndSigner() public {
        uint256 a = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        uint256 b = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        bytes memory sigA = _cancelSig(signerKey, a);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.cancelWithSignature(b, sigA);
        bytes memory sigNew = _cancelSig(0xB0B, a);
        address next = vm.addr(0xB0B);
        vm.prank(owner);
        escrow.setResultsSigner(next);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.cancelWithSignature(a, sigA); // retired signer's cancel is dead
        escrow.cancelWithSignature(a, sigNew);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.cancelWithSignature(a, sigNew); // one-shot
    }

    function test_malleableHighSSignatureRejected() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        _start();
        address[] memory w = _w1(players[0]);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, escrow.resultDigest(id, w));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, w, flipped);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, w, abi.encodePacked(r, s)); // 64-byte compact form refused too
        escrow.finalize(id, w, abi.encodePacked(r, s, v));
    }

    function _cardCup(address winnerA) internal returns (uint256 id) {
        TournamentEscrow.Config memory c = _cfg(address(0), 1 ether, 0, 4, 2, true, _split2(7_000, 3_000));
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 1, place: 0});
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        id = escrow.createTournament(c, prizes, _noBonus());
        vm.stopPrank();
        CardReenterer(payable(winnerA)).joinT{value: 1 ether}(id);
        _joinPol(id, 1, 1 ether);
        _start();
        address[] memory w = _w2(winnerA, players[0]);
        escrow.finalize(id, w, _sign(signerKey, id, w));
    }

    function test_cardHookReentryBlocked_andOnlyHurtsItself() public {
        CardReenterer bad = new CardReenterer(address(escrow));
        vm.deal(address(this), 10 ether);
        uint256 id = _cardCup(address(bad));
        bad.setMode(1);
        vm.expectRevert(); // ReentrancyGuardReentrantCall bubbles through the card transfer
        bad.claimT(id);
        assertFalse(escrow.placeClaimed(id, 0));
        // Runner-up is unaffected by the champion's hostile hook.
        uint256 before = players[0].balance;
        vm.prank(players[0]);
        escrow.claim(id);
        assertEq(players[0].balance - before, 0.6 ether);
        // A hook that refuses cards blocks only its own prize; once it accepts, it claims normally.
        bad.setMode(2);
        vm.expectRevert();
        bad.claimT(id);
        bad.setMode(0);
        bad.claimT(id);
        assertEq(address(bad).balance, 1.4 ether);
        assertEq(cards.balanceOf(address(bad), 1), 1);
        assertEq(address(escrow).balance, 0);
    }

    function test_nativeAndBzbAccountingAreSeparate() public {
        uint256 pol = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        vm.startPrank(creator);
        bzb.approve(address(escrow), 5 ether);
        uint256 z = escrow.createTournament(_cfg(address(bzb), 2 ether, 5 ether, 4, 2, true, _split(10_000)), _noCards(), _noBonus());
        vm.stopPrank();
        _joinPol(pol, 2, 1 ether);
        _joinBzb(z, 2, 2 ether);
        vm.prank(players[3]);
        vm.expectRevert(TournamentEscrow.BadValue.selector);
        escrow.join{value: 1 ether}(z); // POL can't pay a BzB seat
        assertEq(address(escrow).balance, 2 ether);
        assertEq(bzb.balanceOf(address(escrow)), 9 ether);
        _start();
        bytes memory polSig = _sign(signerKey, pol, _w1(players[1]));
        escrow.finalize(pol, _w1(players[1]), polSig);
        vm.prank(players[1]);
        escrow.claim(pol);
        assertEq(address(escrow).balance, 0);
        assertEq(bzb.balanceOf(address(escrow)), 9 ether, "BzB untouched by a POL payout");
    }

    function test_forcedEtherDoesNotChangePayouts() public {
        uint256 id = _create(_cfg(address(0), 1 ether, 0, 4, 2, true, _split(10_000)), 0);
        _joinPol(id, 2, 1 ether);
        vm.deal(address(escrow), address(escrow).balance + 5 ether); // selfdestruct-style forced send
        _start();
        escrow.finalize(id, _w1(players[0]), _sign(signerKey, id, _w1(players[0])));
        assertEq(escrow.shareOf(id, 0), 2 ether);
        vm.prank(players[0]);
        escrow.claim(id);
        assertEq(address(escrow).balance, 5 ether, "stray POL stays put (documented: unrecoverable by design)");
    }

    function test_fullBracket64_gasBounded() public {
        TournamentEscrow.Config memory c = _cfg(address(0), 0.01 ether, 0, 64, 4, true, new uint16[](4));
        c.splitBps[0] = 5_000;
        c.splitBps[1] = 2_500;
        c.splitBps[2] = 1_250;
        c.splitBps[3] = 1_250;
        uint256 id = _create(c, 0);
        address[] memory many = new address[](64);
        for (uint256 i = 0; i < 64; i++) {
            many[i] = address(uint160(0x9000 + i));
            vm.deal(many[i], 1 ether);
            vm.prank(many[i]);
            escrow.join{value: 0.01 ether}(id);
        }
        vm.deal(address(0x9999), 1 ether);
        vm.prank(address(0x9999));
        vm.expectRevert(TournamentEscrow.Full.selector);
        escrow.join{value: 0.01 ether}(id);
        _start();
        address[] memory w = new address[](4);
        for (uint256 i = 0; i < 4; i++) w[i] = many[60 + i];
        bytes memory sig = _sign(signerKey, id, w);
        uint256 g = gasleft();
        escrow.finalize(id, w, sig);
        assertLt(g - gasleft(), 400_000, "finalize does not scale with joiners");
        for (uint256 i = 0; i < 4; i++) {
            vm.prank(w[i]);
            g = gasleft();
            escrow.claim(id);
            assertLt(g - gasleft(), 150_000);
        }
        assertEq(address(escrow).balance, 0);
    }

    /* ---------------------------------------------------------------- fuzz */

    function testFuzz_sharesSumToPool(uint96 buyIn, uint8 joinedRaw, uint16 a, uint16 b) public {
        uint256 joined = bound(joinedRaw, 3, 8);
        uint256 bIn = bound(buyIn, 1, 1_000_000 ether);
        a = uint16(bound(a, 1, 9_998));
        b = uint16(bound(b, 1, 9_999 - a));
        uint16[] memory split = new uint16[](3);
        split[0] = a;
        split[1] = b;
        split[2] = 10_000 - a - b;
        TournamentEscrow.Config memory c = _cfg(address(0), uint128(bIn), 0, 8, 3, true, split);
        uint256 id = _create(c, 0);
        for (uint256 i = 0; i < joined; i++) {
            vm.deal(players[i], bIn);
            vm.prank(players[i]);
            escrow.join{value: bIn}(id);
        }
        _start();
        address[] memory w = new address[](3);
        w[0] = players[0];
        w[1] = players[1];
        w[2] = players[2];
        escrow.finalize(id, w, _sign(signerKey, id, w));
        uint256 total = escrow.shareOf(id, 0) + escrow.shareOf(id, 1) + escrow.shareOf(id, 2);
        assertEq(total, bIn * joined);
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(players[i]);
            escrow.claim(id);
        }
        assertEq(address(escrow).balance, 0);
    }
}
