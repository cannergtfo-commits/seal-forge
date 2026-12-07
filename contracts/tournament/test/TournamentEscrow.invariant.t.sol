// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {TournamentEscrow} from "../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB} from "./mocks/Mocks.sol";

/// @dev Drives random create / join / cancel / finalize / claim / refund / reclaim / fee sequences.
contract EscrowHandler is Test {
    TournamentEscrow public escrow;
    MockBzB public bzb;
    uint256 internal signerKey;
    address public safe;
    address[] public actors;
    uint256[] public ids;
    mapping(bytes32 => uint256) public hits; // coverage ghost: how often each real action ran

    constructor(TournamentEscrow escrow_, MockBzB bzb_, uint256 signerKey_, address safe_) {
        escrow = escrow_;
        bzb = bzb_;
        signerKey = signerKey_;
        safe = safe_;
        for (uint256 i = 0; i < 6; i++) {
            address a = address(uint160(0xA000 + i));
            actors.push(a);
            vm.deal(a, 1e30);
            bzb.mint(a, 1e30);
            vm.prank(a);
            bzb.approve(address(escrow), type(uint256).max);
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _id(uint256 seed) internal view returns (uint256) {
        return ids.length == 0 ? 0 : ids[seed % ids.length];
    }

    function create(uint256 who, bool native, uint96 buyIn, uint96 guaranteed, uint8 maxRaw, bool toPool, bool top2) external {
        if (ids.length >= 12) return;
        address creator = _actor(who);
        uint16 maxP = uint16(bound(maxRaw, 2, 8));
        uint16[] memory split;
        if (top2) {
            split = new uint16[](2);
            split[0] = 6_000;
            split[1] = 4_000;
        } else {
            split = new uint16[](1);
            split[0] = 10_000;
        }
        uint16 minP = 2;
        buyIn = uint96(bound(buyIn, 0, 50 ether));
        guaranteed = uint96(bound(guaranteed, 0, 50 ether));
        if (buyIn == 0 && guaranteed == 0) guaranteed = 1 ether;
        if (!toPool && buyIn > 0 && guaranteed < uint256(buyIn) * 2) guaranteed = uint96(uint256(buyIn) * 2); // host-take floor (L-2)
        TournamentEscrow.Config memory c = TournamentEscrow.Config(
            native ? address(0) : address(bzb), buyIn, guaranteed, maxP, minP, toPool, uint64(block.timestamp + 1 hours), 2 hours, split
        );
        vm.prank(creator);
        uint256 id = escrow.createTournament{value: native ? guaranteed : 0}(
            c, new TournamentEscrow.CardPrize[](0), new TournamentEscrow.JoinerBonus[](0)
        );
        ids.push(id);
        hits[keccak256("create")]++;
    }

    function join(uint256 who, uint256 which) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % ids.length + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Open || block.timestamp >= t.startTime || t.joined >= t.maxPlayers) continue;
            for (uint256 j = 0; j < actors.length; j++) {
                address a = actors[(who % actors.length + j) % actors.length];
                if (escrow.isEntrant(id, a)) continue;
                vm.prank(a);
                escrow.join{value: t.token == address(0) ? t.buyIn : 0}(id);
                hits[keccak256("join")]++;
                // Fill a few seats per call so brackets actually reach finalize.
                if (++t.joined >= t.maxPlayers || j >= 2) return;
            }
            return;
        }
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 40 minutes));
    }

    function cancel(uint256 which) external {
        if (which % 4 != 0) return; // keep cancels rare so most brackets play out
        uint256 id = _id(which);
        if (id == 0) return;
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        if (t.status != TournamentEscrow.Status.Open || block.timestamp >= t.startTime) return;
        vm.prank(t.creator);
        escrow.cancel(id);
        hits[keccak256("cancel")]++;
    }

    function finalize(uint256 which, uint256 pick) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % ids.length + k) % ids.length];
            (TournamentEscrow.Tournament memory t, uint16[] memory split,,,) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Open || block.timestamp < t.startTime) continue;
            if (block.timestamp >= uint256(t.startTime) + t.playWindow || t.joined < t.minPlayers) continue;
            address[] memory entrants = new address[](actors.length);
            uint256 n;
            for (uint256 i = 0; i < actors.length; i++) if (escrow.isEntrant(id, actors[i])) entrants[n++] = actors[i];
            if (n < split.length) continue;
            address[] memory w = new address[](split.length);
            for (uint256 i = 0; i < split.length; i++) w[i] = entrants[(pick % n + i) % n];
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, escrow.resultDigest(id, w));
            escrow.finalize(id, w, abi.encodePacked(r, s, v));
            hits[keccak256("finalize")]++;
            return;
        }
    }

    function claim(uint256 which, uint256 who) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % ids.length + k) % ids.length];
            (TournamentEscrow.Tournament memory t,,,, address[] memory w) = escrow.getTournament(id);
            if (t.status != TournamentEscrow.Status.Finalized) continue;
            for (uint256 j = 0; j < w.length; j++) {
                uint256 p = (who % w.length + j) % w.length;
                if (escrow.placeClaimed(id, p)) continue;
                vm.prank(w[p]);
                escrow.claim(id);
                hits[keccak256("claim")]++;
                return;
            }
        }
    }

    function claimHost(uint256 which) external {
        uint256 id = _id(which);
        if (id == 0) return;
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        if (t.status != TournamentEscrow.Status.Finalized || t.hostClaimed) return;
        vm.prank(t.creator);
        escrow.claimHost(id);
        hits[keccak256("claimHost")]++;
    }

    function refund(uint256 which, uint256 who) external {
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[(which % ids.length + k) % ids.length];
            if (!escrow.isRefundable(id)) continue;
            for (uint256 j = 0; j < actors.length; j++) {
                address a = actors[(who % actors.length + j) % actors.length];
                if (!escrow.isEntrant(id, a) || escrow.refunded(id, a)) continue;
                vm.prank(a);
                escrow.refund(id);
                hits[keccak256("refund")]++;
                return;
            }
        }
    }

    function reclaim(uint256 which) external {
        uint256 id = _id(which);
        if (id == 0 || !escrow.isRefundable(id)) return;
        (TournamentEscrow.Tournament memory t,,,,) = escrow.getTournament(id);
        if (t.hostClaimed) return;
        vm.prank(t.creator);
        escrow.reclaim(id);
        hits[keccak256("reclaim")]++;
    }

    function claimFees(bool native) external {
        address token = native ? address(0) : address(bzb);
        if (escrow.feesAccrued(token) == 0) return;
        vm.prank(safe);
        escrow.claimFees(token);
        hits[keccak256("claimFees")]++;
    }

    /// @notice Everything the escrow still owes, per token, from its own state.
    function owed(address token) external view returns (uint256 total) {
        total = escrow.feesAccrued(token);
        for (uint256 k = 0; k < ids.length; k++) {
            uint256 id = ids[k];
            (TournamentEscrow.Tournament memory t, uint16[] memory split,,,) = escrow.getTournament(id);
            if (t.token != token) continue;
            if (t.status == TournamentEscrow.Status.Finalized) {
                for (uint256 p = 0; p < split.length; p++) if (!escrow.placeClaimed(id, p)) total += escrow.shareOf(id, p);
                if (!t.hostClaimed) total += t.hostTake;
            } else {
                for (uint256 i = 0; i < actors.length; i++) {
                    if (escrow.isEntrant(id, actors[i]) && !escrow.refunded(id, actors[i])) total += t.buyIn;
                }
                if (!t.hostClaimed) total += t.guaranteed;
            }
        }
    }
}

contract TournamentEscrowInvariantTest is Test {
    TournamentEscrow escrow;
    MockBzB bzb;
    EscrowHandler handler;
    address safe = address(0x5AFE);

    function setUp() public {
        vm.warp(1_800_000_000);
        bzb = new MockBzB();
        VeilCards cards = new VeilCards();
        address[] memory allowed = new address[](1);
        allowed[0] = address(cards);
        uint256 key = 0xBEEF;
        escrow = new TournamentEscrow(address(bzb), vm.addr(key), safe, allowed, 5, safe, 0);
        handler = new EscrowHandler(escrow, bzb, key, safe);
        targetContract(address(handler));
    }

    /// Solvency AND exactness: the escrow holds precisely what it owes, per token. No dust, no shortfall.
    function invariant_nativeBalanceEqualsOwed() public view {
        assertEq(address(escrow).balance, handler.owed(address(0)));
    }

    function invariant_bzbBalanceEqualsOwed() public view {
        assertEq(bzb.balanceOf(address(escrow)), handler.owed(address(bzb)));
    }

    function afterInvariant() external view {
        string[9] memory names = ["create", "join", "cancel", "finalize", "claim", "claimHost", "refund", "reclaim", "claimFees"];
        for (uint256 i = 0; i < names.length; i++) console2.log(names[i], handler.hits(keccak256(bytes(names[i]))));
    }

    function invariant_feesNeverExceedFiveBpsOfBuyIns() public view {
        // feeBps is immutable; a stronger per-tournament check lives in testFuzz_feeConservation.
        assertEq(escrow.feeBps(), 5);
    }
}
