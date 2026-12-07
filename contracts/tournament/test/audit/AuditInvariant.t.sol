// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {TournamentEscrow} from "../../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB} from "../mocks/Mocks.sol";

/// @dev Independent invariant handler. Adds what the internal suite does not drive: card prizes and
///      joiner bonuses, signer cancels, joiner-bonus claims, and EVERY owner action (signer rotation,
///      creation pause, ownership hand-over) interleaved with play. Ghosts track per-tournament in/out.
contract AuditHandler is Test {
    TournamentEscrow public escrow;
    MockBzB public bzb;
    VeilCards public cards;
    address public safe;
    address public safe2 = address(0x5AFE2);
    address public currentOwner;
    uint256 public signerKey;
    uint256 internal nextKey = 0xC0FFEE;
    address[] public actors;
    uint256[] public ids;

    mapping(uint256 => uint256) public tokIn; // POL/BzB deposited per tournament
    mapping(uint256 => uint256) public tokOut; // POL/BzB paid out per tournament (excl. fee)
    mapping(uint256 => uint256) public feeOf; // fee booked per tournament
    mapping(uint256 => uint256) public cardsIn;
    mapping(uint256 => uint256) public cardsOut;

    uint256 public ownerDecreasedLiabilities; // must stay 0
    uint256 public ownerCalls;
    mapping(bytes32 => uint256) public hits;

    constructor(TournamentEscrow e, MockBzB b, VeilCards c, uint256 key, address safe_) {
        escrow = e;
        bzb = b;
        cards = c;
        signerKey = key;
        safe = safe_;
        currentOwner = safe_;
        for (uint256 i = 0; i < 6; i++) {
            address a = address(uint160(0xA000 + i));
            actors.push(a);
            vm.deal(a, 1e30);
            bzb.mint(a, 1e30);
            vm.startPrank(a);
            bzb.approve(address(e), type(uint256).max);
            cards.setApprovalForAll(address(e), true);
            vm.stopPrank();
        }
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function _tokBal(address token, address who) internal view returns (uint256) {
        return token == address(0) ? who.balance : bzb.balanceOf(who);
    }

    function _prizes(uint8 cardAmt, uint256 places) internal view returns (TournamentEscrow.CardPrize[] memory prizes) {
        if (cardAmt % 3 == 0) return new TournamentEscrow.CardPrize[](0);
        prizes = new TournamentEscrow.CardPrize[](1);
        prizes[0] =
            TournamentEscrow.CardPrize({nft: address(cards), id: 1, amount: cardAmt, place: uint8(cardAmt % places)});
    }

    function _bonus(uint8 bonusEach) internal view returns (TournamentEscrow.JoinerBonus[] memory bonus) {
        if (bonusEach % 2 == 0) return new TournamentEscrow.JoinerBonus[](0);
        bonus = new TournamentEscrow.JoinerBonus[](1);
        bonus[0] = TournamentEscrow.JoinerBonus({nft: address(cards), id: 1, amountEach: bound(bonusEach, 1, 9)});
    }

    function _cfg(bool native, uint96 buyIn, uint96 guaranteed, uint8 maxRaw, bool toPool, bool top2)
        internal
        view
        returns (TournamentEscrow.Config memory c)
    {
        uint16[] memory split;
        if (top2) {
            split = new uint16[](2);
            split[0] = 7_000;
            split[1] = 3_000;
        } else {
            split = new uint16[](1);
            split[0] = 10_000;
        }
        buyIn = uint96(bound(buyIn, 0, 20 ether));
        guaranteed = uint96(bound(guaranteed, 0, 20 ether));
        if (buyIn == 0 && guaranteed == 0) guaranteed = 1 ether;
        if (!toPool && buyIn > 0 && guaranteed < uint256(buyIn) * 2) guaranteed = uint96(uint256(buyIn) * 2); // host-take floor (L-2)
        c = TournamentEscrow.Config(
            native ? address(0) : address(bzb),
            buyIn,
            guaranteed,
            uint16(bound(maxRaw, 2, 6)),
            2,
            toPool,
            uint64(block.timestamp + 1 hours),
            2 hours,
            split
        );
    }

    function create(
        uint256 who,
        bool native,
        uint96 buyIn,
        uint96 guaranteed,
        uint8 maxRaw,
        bool toPool,
        bool top2,
        uint8 cardAmt,
        uint8 bonusEach
    ) external {
        if (ids.length >= 10 || escrow.creationPaused()) return;
        TournamentEscrow.Config memory c = _cfg(native, buyIn, guaranteed, maxRaw, toPool, top2);
        TournamentEscrow.CardPrize[] memory prizes = _prizes(cardAmt, c.splitBps.length);
        TournamentEscrow.JoinerBonus[] memory bonus = _bonus(bonusEach);
        vm.prank(actors[who % actors.length]);
        uint256 id = escrow.createTournament{value: native ? c.guaranteed : 0}(c, prizes, bonus);
        ids.push(id);
        hits[keccak256("create")]++;
        tokIn[id] += c.guaranteed;
        cardsIn[id] += (prizes.length == 1 ? prizes[0].amount : 0)
            + (bonus.length == 1 ? bonus[0].amountEach * c.maxPlayers : 0);
    }

    function join(uint256 who, uint256 which) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Open || block.timestamp >= t.startTime || t.joined >= t.maxPlayers) continue;
            if (!_signerLive(id)) continue;
            uint256 seated;
            for (uint256 j = 0; j < actors.length && seated < 3 && t.joined < t.maxPlayers; j++) {
                address a = actors[(who % 64 + j) % actors.length];
                if (escrow.isEntrant(id, a)) continue;
                vm.prank(a);
                escrow.join{value: t.token == address(0) ? t.buyIn : 0}(id);
                tokIn[id] += t.buyIn;
                hits[keccak256("join")]++;
                t.joined++;
                seated++;
            }
            return;
        }
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 50 minutes));
    }

    function signerCancel(uint256 which) external {
        if (ids.length == 0 || which % 5 != 0) return;
        uint256 id = ids[which % ids.length];
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        if (t.status != TournamentEscrow.Status.Open) return;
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
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        escrow.cancelWithSignature(id, abi.encodePacked(r, s, v));
        hits[keccak256("signerCancel")]++;
    }

    function finalize(uint256 which, uint256 pick) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t, uint16[] memory split,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Open || block.timestamp < t.startTime) continue;
            if (block.timestamp >= uint256(t.startTime) + t.playWindow || t.joined < t.minPlayers) continue;
            if (!_signerLive(id)) continue;
            address[] memory entrants = new address[](actors.length);
            uint256 n;
            for (uint256 i = 0; i < actors.length; i++) {
                if (escrow.isEntrant(id, actors[i])) entrants[n++] = actors[i];
            }
            address[] memory w = new address[](split.length);
            for (uint256 i = 0; i < split.length; i++) {
                w[i] = entrants[(pick % 64 + i) % n];
            }
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, escrow.resultDigest(id, w));
            uint256 feeBefore = escrow.feesAccrued(t.token);
            escrow.finalize(id, w, abi.encodePacked(r, s, v));
            assertEq(escrow.feesAccrued(t.token), feeBefore, "fee is only booked after the review window");
            feeOf[id] = escrow.feeOf(id);
            hits[keccak256("finalize")]++;
            return;
        }
    }

    function claim(uint256 which, uint256 who) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,, address[] memory w) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Finalized || !_claimOpen(id)) continue;
            for (uint256 j = 0; j < w.length; j++) {
                uint256 p = (who % 64 + j) % w.length;
                if (escrow.placeClaimed(id, p)) continue;
                uint256 tb = _tokBal(t.token, w[p]);
                uint256 cb = cards.balanceOf(w[p], 1);
                vm.prank(w[p]);
                if ((who >> 8) % 2 == 1) {
                    escrow.claimTokensOnly(id); // L-1 split claim: cards wait for claimCards
                    hits[keccak256("claimTokensOnly")]++;
                } else {
                    escrow.claim(id);
                    hits[keccak256("claim")]++;
                }
                tokOut[id] += _tokBal(t.token, w[p]) - tb;
                cardsOut[id] += cards.balanceOf(w[p], 1) - cb;
                return;
            }
        }
    }

    function claimCards(uint256 which) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            uint256 pending = escrow.cardsPending(id);
            if (pending == 0) continue;
            (,,,, address[] memory w) = escrow.getTournament(id);
            for (uint256 p = 0; p < w.length; p++) {
                if (pending & (1 << p) == 0) continue;
                uint256 cb = cards.balanceOf(w[p], 1);
                vm.prank(w[p]);
                escrow.claimCards(id);
                hits[keccak256("claimCards")]++;
                cardsOut[id] += cards.balanceOf(w[p], 1) - cb;
                return;
            }
        }
    }

    function claimBonus(uint256 which, uint256 who) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,, TournamentEscrow.JoinerBonus[] memory b,) =
                escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Finalized || b.length == 0 || !_claimOpen(id)) continue;
            for (uint256 j = 0; j < actors.length; j++) {
                address a = actors[(who % 64 + j) % actors.length];
                if (!escrow.isEntrant(id, a) || escrow.bonusClaimed(id, a)) continue;
                uint256 cb = cards.balanceOf(a, 1);
                vm.prank(a);
                escrow.claimJoinerBonus(id);
                hits[keccak256("claimBonus")]++;
                cardsOut[id] += cards.balanceOf(a, 1) - cb;
                return;
            }
        }
    }

    function claimHost(uint256 which) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Finalized || t.hostClaimed || !_claimOpen(id)) continue;
            uint256 tb = _tokBal(t.token, t.creator);
            uint256 cb = cards.balanceOf(t.creator, 1);
            vm.prank(t.creator);
            escrow.claimHost(id);
            hits[keccak256("claimHost")]++;
            tokOut[id] += _tokBal(t.token, t.creator) - tb;
            cardsOut[id] += cards.balanceOf(t.creator, 1) - cb;
            return;
        }
    }

    function refund(uint256 which, uint256 who) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            if (!escrow.isRefundable(id)) continue;
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            for (uint256 j = 0; j < actors.length; j++) {
                address a = actors[(who % 64 + j) % actors.length];
                if (!escrow.isEntrant(id, a) || escrow.refunded(id, a)) continue;
                uint256 tb = _tokBal(t.token, a);
                vm.prank(a);
                escrow.refund(id);
                hits[keccak256("refund")]++;
                assertEq(_tokBal(t.token, a) - tb, t.buyIn, "refund is always 100%");
                tokOut[id] += t.buyIn;
                return;
            }
        }
    }

    function reclaim(uint256 which) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            if (!escrow.isRefundable(id)) continue;
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            if (t.hostClaimed) continue;
            uint256 tb = _tokBal(t.token, t.creator);
            uint256 cb = cards.balanceOf(t.creator, 1);
            vm.prank(t.creator);
            escrow.reclaim(id);
            hits[keccak256("reclaim")]++;
            tokOut[id] += _tokBal(t.token, t.creator) - tb;
            cardsOut[id] += cards.balanceOf(t.creator, 1) - cb;
            return;
        }
    }

    function claimFees(bool native) external {
        address token = native ? address(0) : address(bzb);
        if (escrow.feesAccrued(token) == 0) return;
        vm.prank(safe); // fee recipient
        escrow.claimFees(token);
        hits[keccak256("claimFees")]++;
    }

    /* ------------------------------------------------ owner actions: must never reduce liabilities */

    function ownerRotate(uint256 seed) external {
        if (seed % 16 != 0) return; // rare, so brackets still play out between rotations
        (uint256 p, uint256 c, uint256 b) = this.liabilities();
        uint256 k = nextKey++;
        vm.prank(currentOwner);
        escrow.setResultsSigner(vm.addr(k));
        signerKey = k;
        _afterOwner(p, c, b);
    }

    function ownerPause(bool on) external {
        (uint256 p, uint256 c, uint256 b) = this.liabilities();
        vm.prank(currentOwner);
        escrow.setCreationPaused(on);
        _afterOwner(p, c, b);
    }

    function ownerHandOver() external {
        (uint256 p, uint256 c, uint256 b) = this.liabilities();
        address next = currentOwner == safe ? safe2 : safe;
        vm.prank(currentOwner);
        escrow.transferOwnership(next);
        vm.prank(next);
        escrow.acceptOwnership();
        currentOwner = next;
        _afterOwner(p, c, b);
    }

    function ownerVeto(uint256 which) external {
        if (which % 3 != 0) return;
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % 64 + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Finalized || block.timestamp >= escrow.claimableAt(id)) continue;
            (uint256 p, uint256 c, uint256 b) = this.liabilities();
            uint256 ob = currentOwner.balance + bzb.balanceOf(currentOwner) + cards.balanceOf(currentOwner, 1);
            vm.prank(currentOwner);
            escrow.vetoResult(id);
            feeOf[id] = 0;
            hits[keccak256("veto")]++;
            assertEq(
                currentOwner.balance + bzb.balanceOf(currentOwner) + cards.balanceOf(currentOwner, 1),
                ob,
                "veto pays the owner nothing"
            );
            _afterOwner(p, c, b);
            return;
        }
    }

    function _afterOwner(uint256 p, uint256 c, uint256 b) internal {
        ownerCalls++;
        (uint256 p2, uint256 c2, uint256 b2) = this.liabilities();
        if (p2 < p || c2 < c || b2 < b) ownerDecreasedLiabilities++;
    }

    /* ------------------------------------------------ views */

    /// @dev Fixed contract: each tournament is bound to its creation-time signer; claims open after resultDelay.
    function _signerLive(uint256 id) internal view returns (bool) {
        return escrow.signerOf(id) == vm.addr(signerKey) && !escrow.retiredSigner(escrow.signerOf(id));
    }

    function _claimOpen(uint256 id) internal view returns (bool) {
        return block.timestamp >= escrow.claimableAt(id);
    }

    /// Liabilities per asset: POL, BzB, card id 1. Entitlements still owed to anyone (incl. fees).
    function liabilities() external view returns (uint256 pol, uint256 cardOwed, uint256 bzbOwed) {
        pol = escrow.feesAccrued(address(0));
        bzbOwed = escrow.feesAccrued(address(bzb));
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[k];
            (
                TournamentEscrow.Tournament memory t,
                uint16[] memory split,
                TournamentEscrow.CardPrize[] memory cp,
                TournamentEscrow.JoinerBonus[] memory jb,
            ) = escrow.getTournament(id);
            uint256 owedTok;
            uint256 owedCards;
            if (t.status == TournamentEscrow.Status.Finalized) {
                uint256 pendingCards = escrow.cardsPending(id);
                for (uint256 p = 0; p < split.length; p++) {
                    bool claimed = escrow.placeClaimed(id, p);
                    if (!claimed) owedTok += escrow.shareOf(id, p);
                    if (claimed && pendingCards & (1 << p) == 0) continue;
                    for (uint256 i = 0; i < cp.length; i++) {
                        if (cp[i].place == p) owedCards += cp[i].amount;
                    }
                }
                if (!escrow.feeSettled(id)) owedTok += escrow.feeOf(id);
                if (!t.hostClaimed) {
                    owedTok += t.hostTake;
                    for (uint256 i = 0; i < jb.length; i++) {
                        owedCards += jb[i].amountEach * (t.maxPlayers - t.joined);
                    }
                }
                for (uint256 a = 0; a < actors.length; a++) {
                    if (escrow.isEntrant(id, actors[a]) && !escrow.bonusClaimed(id, actors[a])) {
                        for (uint256 i = 0; i < jb.length; i++) {
                            owedCards += jb[i].amountEach;
                        }
                    }
                }
            } else {
                for (uint256 a = 0; a < actors.length; a++) {
                    if (escrow.isEntrant(id, actors[a]) && !escrow.refunded(id, actors[a])) owedTok += t.buyIn;
                }
                if (!t.hostClaimed) {
                    owedTok += t.guaranteed;
                    for (uint256 i = 0; i < cp.length; i++) {
                        owedCards += cp[i].amount;
                    }
                    for (uint256 i = 0; i < jb.length; i++) {
                        owedCards += jb[i].amountEach * t.maxPlayers;
                    }
                }
            }
            if (t.token == address(0)) pol += owedTok;
            else bzbOwed += owedTok;
            cardOwed += owedCards;
        }
    }

    function conservationHolds() external view returns (bool) {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[k];
            if (tokOut[id] + feeOf[id] > tokIn[id]) return false;
            if (cardsOut[id] > cardsIn[id]) return false;
        }
        return true;
    }
}

contract AuditInvariant is Test {
    TournamentEscrow escrow;
    MockBzB bzb;
    VeilCards cards;
    AuditHandler handler;
    address safe = address(0x5AFE);

    function setUp() public {
        vm.warp(1_800_000_000);
        bzb = new MockBzB();
        cards = new VeilCards();
        cards.seal(1, 1, 1, keccak256("a"), "ipfs://bafybeigdyrztm2mreqzh4ogxlc5gv3hm7y7hz3jb4uahlhj3d3kxolkeqa/1.json");
        cards.setMinter(address(this));
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        uint256 key = 0xBEEF;
        escrow = new TournamentEscrow(address(bzb), vm.addr(key), safe, allowed, 5, safe, 1 hours);
        for (uint256 i = 0; i < 6; i++) {
            cards.mint(address(uint160(0xA000 + i)), 1, 1e6);
        }
        handler = new AuditHandler(escrow, bzb, cards, key, safe);
        targetContract(address(handler));
    }

    function invariant_polBalanceCoversLiabilities() public view {
        (uint256 pol,,) = handler.liabilities();
        assertGe(address(escrow).balance, pol);
    }

    function invariant_bzbBalanceCoversLiabilities() public view {
        (,, uint256 b) = handler.liabilities();
        assertGe(bzb.balanceOf(address(escrow)), b);
    }

    function invariant_cardBalanceCoversLiabilities() public view {
        (, uint256 c,) = handler.liabilities();
        assertGe(cards.balanceOf(address(escrow), 1), c);
    }

    function invariant_ownerNeverDecreasesLiabilities() public view {
        assertEq(handler.ownerDecreasedLiabilities(), 0);
    }

    function invariant_perTournamentOutNeverExceedsIn() public view {
        assertTrue(handler.conservationHolds());
    }

    function afterInvariant() external view {
        string[13] memory n = [
            "create",
            "join",
            "signerCancel",
            "finalize",
            "claim",
            "claimBonus",
            "claimHost",
            "refund",
            "reclaim",
            "claimFees",
            "veto",
            "claimTokensOnly",
            "claimCards"
        ];
        for (uint256 i = 0; i < 13; i++) {
            console2.log(n[i], handler.hits(keccak256(bytes(n[i]))));
        }
        console2.log("ownerCalls", handler.ownerCalls());
    }

    function invariant_feeImmutable() public view {
        assertEq(escrow.feeBps(), 5);
        assertEq(escrow.feeRecipient(), safe);
    }
}
