// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {TournamentEscrow} from "../../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB} from "../mocks/Mocks.sol";

/// @dev Accepts POL but refuses every ERC-1155 (e.g. a minimal smart wallet).
contract PolOnlyWallet {
    function joinT(TournamentEscrow e, uint256 id) external payable {
        e.join{value: msg.value}(id);
    }

    function claimT(TournamentEscrow e, uint256 id) external {
        e.claim(id);
    }

    function claimTokensOnlyT(TournamentEscrow e, uint256 id) external {
        e.claimTokensOnly(id);
    }

    function claimCardsT(TournamentEscrow e, uint256 id) external {
        e.claimCards(id);
    }

    receive() external payable {}
}

/// Independent audit regression tests. On the audited commit 054970c the M-1 / M-2 scenarios succeed
/// (see commit f685ec5, where these were test_poc_*). With the fix (per-tournament signer binding +
/// owner-veto review window) they must fail closed into 100% refunds.
contract AuditPoC is Test {
    TournamentEscrow escrow;
    MockBzB bzb;
    VeilCards cards;

    uint256 serverKey = 0x5E4E4;
    address safe = address(0x5AFE);
    address creator = address(0xC0);
    address[] players;
    uint64 constant DELAY = 6 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        bzb = new MockBzB();
        cards = new VeilCards();
        cards.seal(1, 1, 1, keccak256("a"), "ipfs://bafybeigdyrztm2mreqzh4ogxlc5gv3hm7y7hz3jb4uahlhj3d3kxolkeqa/1.json");
        cards.setMinter(address(this));
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        escrow = new TournamentEscrow(address(bzb), vm.addr(serverKey), safe, allowed, 5, safe, DELAY);
        for (uint256 i = 0; i < 6; i++) {
            address p = address(uint160(0x1000 + i));
            players.push(p);
            vm.deal(p, 100 ether);
        }
        vm.deal(creator, 1_000 ether);
        cards.mint(creator, 1, 10);
    }

    function _one() internal pure returns (uint16[] memory s) {
        s = new uint16[](1);
        s[0] = 10_000;
    }

    function _create(uint128 buyIn, uint128 guaranteed, bool toPool) internal returns (uint256 id) {
        TournamentEscrow.Config memory c = TournamentEscrow.Config({
            token: address(0),
            buyIn: buyIn,
            guaranteed: guaranteed,
            maxPlayers: 8,
            minPlayers: 2,
            buyInsToPool: toPool,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 1 days,
            splitBps: _one()
        });
        vm.prank(creator);
        id = escrow.createTournament{value: guaranteed}(
            c, new TournamentEscrow.CardPrize[](0), new TournamentEscrow.JoinerBonus[](0)
        );
    }

    function _sig(uint256 key, uint256 id, address[] memory w) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, escrow.resultDigest(id, w));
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

    function _w(address a) internal pure returns (address[] memory w) {
        w = new address[](1);
        w[0] = a;
    }

    /// M-1 fixed: a signer-key holder that buys a seat and crowns itself cannot claim inside the review
    /// window; the owner's veto turns the tournament into 100% refunds and the owner gains nothing.
    function test_fix_M1_leakedSignerResultIsVetoedIntoRefunds() public {
        address attacker = address(0xBAD);
        vm.deal(attacker, 10 ether);
        uint256 id = _create(1 ether, 50 ether, true);
        for (uint256 i = 0; i < 4; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.prank(attacker);
        escrow.join{value: 1 ether}(id);
        vm.warp(block.timestamp + 1 hours);
        bytes memory sig = _sig(serverKey, id, _w(attacker));
        vm.prank(attacker);
        vm.expectRevert(TournamentEscrow.ResultPending.selector);
        escrow.finalizeAndClaim(id, _w(attacker), sig);
        escrow.finalize(id, _w(attacker), sig);
        vm.prank(attacker);
        vm.expectRevert(TournamentEscrow.ResultPending.selector);
        escrow.claim(id);

        uint256 safeBefore = safe.balance;
        vm.prank(safe);
        escrow.vetoResult(id);
        assertEq(safe.balance, safeBefore, "veto never pays the owner");
        assertTrue(escrow.isRefundable(id));
        assertEq(escrow.feeOf(id), 0, "no fee on a vetoed result");

        uint256 a0 = attacker.balance;
        vm.prank(attacker);
        escrow.refund(id);
        assertEq(attacker.balance - a0, 1 ether, "attacker only gets its own buy-in back");
        for (uint256 i = 0; i < 4; i++) {
            uint256 b = players[i].balance;
            vm.prank(players[i]);
            escrow.refund(id);
            assertEq(players[i].balance - b, 1 ether);
        }
        uint256 c0 = creator.balance;
        vm.prank(creator);
        escrow.reclaim(id);
        assertEq(creator.balance - c0, 50 ether);
        assertEq(address(escrow).balance, 0);
        assertEq(escrow.feesAccrued(address(0)), 0);
    }

    function test_fix_vetoOnlyOwner_onlyInWindow_andHonestResultPaysAfterDelay() public {
        uint256 id = _create(1 ether, 0, true);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[0]), _sig(serverKey, id, _w(players[0])));
        vm.prank(players[1]);
        vm.expectRevert();
        escrow.vetoResult(id);
        vm.warp(block.timestamp + DELAY);
        vm.prank(safe);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.vetoResult(id);
        uint256 b = players[0].balance;
        vm.prank(players[0]);
        escrow.claim(id);
        uint256 fee = (2 ether * 5) / 10_000;
        assertEq(players[0].balance - b, 2 ether - fee);
        assertEq(escrow.feesAccrued(address(0)), fee);
        vm.prank(safe);
        escrow.claimFees(address(0));
        assertEq(address(escrow).balance, 0);
    }

    function test_fix_settleFeeWithoutClaims() public {
        uint256 id = _create(1 ether, 0, true);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[0]), _sig(serverKey, id, _w(players[0])));
        vm.expectRevert(TournamentEscrow.ResultPending.selector);
        escrow.settleFee(id);
        vm.warp(block.timestamp + DELAY);
        escrow.settleFee(id);
        escrow.settleFee(id); // idempotent
        assertEq(escrow.feesAccrued(address(0)), (2 ether * 5) / 10_000);
    }

    /// M-2 fixed: a rotation cannot hand an existing tournament to the owner's key. The tournament stops
    /// taking joins and opens refunds instead.
    function test_fix_M2_rotationFreezesJoinsAndOpensRefunds() public {
        uint256 id = _create(1 ether, 20 ether, true);
        for (uint256 i = 0; i < 5; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        uint256 ownerKey = 0x0E4E4;
        address ownerSeat = vm.addr(ownerKey);
        vm.deal(ownerSeat, 1 ether);
        vm.prank(safe);
        escrow.setResultsSigner(ownerSeat);
        vm.prank(ownerSeat);
        vm.expectRevert(TournamentEscrow.NotOpen.selector);
        escrow.join{value: 1 ether}(id);
        assertTrue(escrow.isRefundable(id));
        for (uint256 i = 0; i < 5; i++) {
            uint256 b = players[i].balance;
            vm.prank(players[i]);
            escrow.refund(id);
            assertEq(players[i].balance - b, 1 ether);
        }
        vm.prank(creator);
        escrow.reclaim(id);
        assertEq(address(escrow).balance, 0);
    }

    function test_fix_M2_newKeyCannotFinalizeRunningTournament() public {
        uint256 id = _create(1 ether, 0, true);
        for (uint256 i = 0; i < 4; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 2 hours);
        uint256 newKey = 0x0E4E5;
        vm.prank(safe);
        escrow.setResultsSigner(vm.addr(newKey));
        bytes memory forged = _sig(newKey, id, _w(players[3]));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, _w(players[3]), forged);
        bytes memory retired = _sig(serverKey, id, _w(players[0]));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.finalize(id, _w(players[0]), retired);
        assertTrue(escrow.isRefundable(id));
        // The current signer may still cancel it (refund-only power); the retired one may not.
        bytes memory oldCancel = _cancelSig(serverKey, id);
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        escrow.cancelWithSignature(id, oldCancel);
        escrow.cancelWithSignature(id, _cancelSig(newKey, id));
    }

    function test_fix_newTournamentsBindTheNewSigner() public {
        uint256 newKey = 0x0E4E6;
        vm.prank(safe);
        escrow.setResultsSigner(vm.addr(newKey));
        uint256 id = _create(1 ether, 0, true);
        assertEq(escrow.signerOf(id), vm.addr(newKey));
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[1]), _sig(newKey, id, _w(players[1])));
    }

    function test_fix_resultDelayCapped() public {
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        new TournamentEscrow(address(bzb), vm.addr(serverKey), safe, allowed, 5, safe, 7 days + 1);
    }

    /// L-1 (open, recommendation): a winner that can take POL but not ERC-1155 loses its POL prize too.
    function test_poc_L1_cardRefusalBlocksTokenPrize() public {
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 1, place: 0});
        TournamentEscrow.Config memory c = TournamentEscrow.Config({
            token: address(0),
            buyIn: 1 ether,
            guaranteed: 0,
            maxPlayers: 4,
            minPlayers: 2,
            buyInsToPool: true,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 1 days,
            splitBps: _one()
        });
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        uint256 id = escrow.createTournament(c, prizes, new TournamentEscrow.JoinerBonus[](0));
        vm.stopPrank();
        PolOnlyWallet w = new PolOnlyWallet();
        w.joinT{value: 1 ether}(escrow, id);
        vm.prank(players[0]);
        escrow.join{value: 1 ether}(id);
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(address(w)), _sig(serverKey, id, _w(address(w))));
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert();
        w.claimT(escrow, id);
        assertEq(address(w).balance, 0);
    }

    /// L-2 (fixed): host-take mode must guarantee at least buyIn * minPlayers, so a dust prize is refused.
    function test_fix_L2_hostTakeNeedsMinimumFieldGuarantee() public {
        TournamentEscrow.Config memory c = TournamentEscrow.Config({
            token: address(0),
            buyIn: 1 ether,
            guaranteed: 1,
            maxPlayers: 8,
            minPlayers: 2,
            buyInsToPool: false,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 1 days,
            splitBps: _one()
        });
        TournamentEscrow.CardPrize[] memory none = new TournamentEscrow.CardPrize[](0);
        TournamentEscrow.JoinerBonus[] memory noBonus = new TournamentEscrow.JoinerBonus[](0);
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament{value: 1}(c, none, noBonus);
        c.guaranteed = 2 ether - 1;
        vm.prank(creator);
        vm.expectRevert(TournamentEscrow.BadConfig.selector);
        escrow.createTournament{value: 2 ether - 1}(c, none, noBonus);
        // Exactly buyIn * minPlayers is accepted: at the minimum field the host cannot profit.
        uint256 id = _create(1 ether, 2 ether, false);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[0]), _sig(serverKey, id, _w(players[0])));
        assertEq(escrow.shareOf(id, 0), 2 ether);
        // Pool-mode tournaments keep any guarantee (buy-ins already go to winners).
        _create(1 ether, 0, true);
    }

    /// L-1 (fixed): a wallet that refuses ERC-1155 takes its token prize with claimTokensOnly; cards stay claimable.
    function test_fix_L1_tokensOnlyThenCards() public {
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 1, place: 0});
        TournamentEscrow.Config memory c = TournamentEscrow.Config({
            token: address(0),
            buyIn: 1 ether,
            guaranteed: 0,
            maxPlayers: 4,
            minPlayers: 2,
            buyInsToPool: true,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 1 days,
            splitBps: _one()
        });
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        uint256 id = escrow.createTournament(c, prizes, new TournamentEscrow.JoinerBonus[](0));
        vm.stopPrank();
        PolOnlyWallet w = new PolOnlyWallet();
        w.joinT{value: 1 ether}(escrow, id);
        vm.prank(players[0]);
        escrow.join{value: 1 ether}(id);
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(address(w)), _sig(serverKey, id, _w(address(w))));
        vm.expectRevert(TournamentEscrow.ResultPending.selector);
        w.claimTokensOnlyT(escrow, id);
        vm.warp(block.timestamp + DELAY);
        w.claimTokensOnlyT(escrow, id);
        assertEq(address(w).balance, 2 ether - (2 ether * 5) / 10_000);
        assertEq(escrow.cardsPending(id), 1);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        w.claimTokensOnlyT(escrow, id); // no double pay
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        w.claimT(escrow, id);
        vm.expectRevert(); // still refuses cards: only its own cards stay put
        w.claimCardsT(escrow, id);
        vm.prank(players[0]);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claimCards(id); // not the winner
        assertEq(cards.balanceOf(address(escrow), 1), 1);
    }

    /// L-1: a normal wallet can split the claim and still receives its cards afterwards.
    function test_fix_L1_cardsClaimableAfterTokensOnly() public {
        TournamentEscrow.CardPrize[] memory prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] = TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: 1, place: 0});
        TournamentEscrow.Config memory c = TournamentEscrow.Config({
            token: address(0),
            buyIn: 1 ether,
            guaranteed: 0,
            maxPlayers: 4,
            minPlayers: 2,
            buyInsToPool: true,
            startTime: uint64(block.timestamp + 1 hours),
            playWindow: 1 days,
            splitBps: _one()
        });
        vm.startPrank(creator);
        cards.setApprovalForAll(address(escrow), true);
        uint256 id = escrow.createTournament(c, prizes, new TournamentEscrow.JoinerBonus[](0));
        vm.stopPrank();
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[1]), _sig(serverKey, id, _w(players[1])));
        vm.warp(block.timestamp + DELAY);
        vm.startPrank(players[1]);
        escrow.claimTokensOnly(id);
        escrow.claimCards(id);
        vm.expectRevert(TournamentEscrow.NothingToClaim.selector);
        escrow.claimCards(id);
        vm.stopPrank();
        assertEq(cards.balanceOf(players[1], 1), 1);
        assertEq(escrow.cardsPending(id), 0);
    }

    /// Info: a result can still be posted in the first second of the play window (now reviewable).
    function test_poc_I_finalizeAtStartBeforeAnyMatch() public {
        uint256 id = _create(1 ether, 0, true);
        for (uint256 i = 0; i < 2; i++) {
            vm.prank(players[i]);
            escrow.join{value: 1 ether}(id);
        }
        vm.warp(block.timestamp + 1 hours);
        escrow.finalize(id, _w(players[1]), _sig(serverKey, id, _w(players[1])));
        assertEq(escrow.claimableAt(id), block.timestamp + DELAY);
    }
}
