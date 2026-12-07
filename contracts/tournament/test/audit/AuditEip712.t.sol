// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {TournamentEscrow} from "../../src/TournamentEscrow.sol";
import {VeilCards} from "@seal-forge/VeilCards.sol";
import {MockBzB} from "../mocks/Mocks.sol";

/// Cross-check: the contract's Result digest equals viem 2.57.2 hashTypedData (what the server signs).
/// Reference value produced by: hashTypedData({domain:{name:"SealForgeTournaments",version:"1",
/// chainId:31337, verifyingContract:0x...0e5c40}, types:{Result:[uint256 tournamentId, address[] winners]},
/// message:{tournamentId:7, winners:[0x...1001, 0x...1002]}}).
contract AuditEip712 is Test {
    function test_resultDigestMatchesViem() public {
        address at = address(0x0e5c40);
        address[] memory allowed = new address[](1);
        allowed[0] = address(new VeilCards());
        deployCodeTo(
            "TournamentEscrow.sol:TournamentEscrow",
            abi.encode(
                address(new MockBzB()), address(0x5167), address(0x5AFE), allowed, uint16(5), address(0x5AFE), uint64(0)
            ),
            at
        );
        assertEq(block.chainid, 31337);
        address[] memory w = new address[](2);
        w[0] = address(0x1001);
        w[1] = address(0x1002);
        assertEq(
            TournamentEscrow(at).resultDigest(7, w), 0xf80d2cc7501544ae0aebba7f74e076efd624540344f36cec480435c947646663
        );
        // Order matters: a reordered list is a different result.
        w[0] = address(0x1002);
        w[1] = address(0x1001);
        assertTrue(
            TournamentEscrow(at).resultDigest(7, w)
                != 0xf80d2cc7501544ae0aebba7f74e076efd624540344f36cec480435c947646663
        );
    }

    /// Malleability: the high-s twin of a valid signature and 64-byte compact form are rejected.
    function test_highSAndCompactRejected() public {
        uint256 key = 0xA11CE;
        address[] memory allowed = new address[](1);
        allowed[0] = address(new VeilCards());
        TournamentEscrow e =
            new TournamentEscrow(address(new MockBzB()), vm.addr(key), address(0x5AFE), allowed, 0, address(0), 0);
        uint16[] memory split = new uint16[](1);
        split[0] = 10_000;
        e.createTournament(
            TournamentEscrow.Config(
                address(0), 1 ether, 0, 2, 2, true, uint64(block.timestamp + 1 hours), 1 hours, split
            ),
            new TournamentEscrow.CardPrize[](0),
            new TournamentEscrow.JoinerBonus[](0)
        );
        bytes32 structHash = keccak256(abi.encode(e.CANCEL_TYPEHASH(), uint256(1)));
        (, string memory name, string memory version, uint256 chainId, address vc,,) = e.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                vc
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory high = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        e.cancelWithSignature(1, high);
        bytes32 vs = bytes32(uint256(s) | (uint256(v - 27) << 255));
        vm.expectRevert(TournamentEscrow.BadSignature.selector);
        e.cancelWithSignature(1, abi.encodePacked(r, vs));
        e.cancelWithSignature(1, abi.encodePacked(r, s, v)); // the canonical form works
    }
}
