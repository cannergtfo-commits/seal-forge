// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TournamentEscrow} from "../src/TournamentEscrow.sol";

/// @notice NOT RUN by the PR. Deploys the escrow wired to the live Seal Forge tokens.
/// Usage (Polygon, after a security review):
///   RESULTS_SIGNER=0x... ESCROW_OWNER=0x... ALLOW_POLYGON_MAINNET=1 \
///   forge script script/DeployTournamentEscrow.s.sol --rpc-url $RPC --keystore <ks> --broadcast
contract DeployTournamentEscrow is Script {
    address constant BZB = 0x462D8d82C2B2D2DDabf7f8a93928De09d47A5807;
    address constant CARDS_NFT = 0x7a8adc62073798dF9D7E7fD856CBb30ee3ca5e8a;
    address constant BLAZAR_NFT = 0x6759b66ED009e655C25369BB2A23d3337b6F7dcE;
    address constant KAGE_NFT = 0xFD0dA17EC51b3f364e71F7AAa54E570368d03053;
    address constant ASHEN_NFT = 0x0FD14e4B3ed44230456299b53F1F879A58c3299A;

    function run() external returns (TournamentEscrow escrow) {
        if (block.chainid == 137 && !vm.envOr("ALLOW_POLYGON_MAINNET", false)) revert("mainnet deploy needs ALLOW_POLYGON_MAINNET=1");
        address signer = vm.envAddress("RESULTS_SIGNER");
        address owner = vm.envAddress("ESCROW_OWNER");
        address bzb = vm.envOr("BZB_TOKEN", BZB);
        address[] memory cards = new address[](4);
        cards[0] = vm.envOr("CARDS_NFT", CARDS_NFT);
        cards[1] = vm.envOr("BLAZAR_NFT", BLAZAR_NFT);
        cards[2] = vm.envOr("KAGE_NFT", KAGE_NFT);
        cards[3] = vm.envOr("ASHEN_NFT", ASHEN_NFT);
        vm.startBroadcast();
        escrow = new TournamentEscrow(bzb, signer, owner, cards, 0, address(0));
        vm.stopBroadcast();
        // Read back every parameter.
        require(address(escrow.bzb()) == bzb, "bzb");
        require(escrow.resultsSigner() == signer, "signer");
        require(escrow.owner() == owner, "owner");
        require(escrow.feeBps() == 0, "fee");
        for (uint256 i = 0; i < cards.length; i++) require(escrow.cardContract(cards[i]), "cards");
        console2.log("TournamentEscrow", address(escrow));
    }
}
