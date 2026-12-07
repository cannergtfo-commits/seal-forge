// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TournamentEscrow} from "../src/TournamentEscrow.sol";

/// @notice NOT RUN by the PR. Deploys the escrow wired to the live Seal Forge tokens.
/// Defaults: owner AND fee recipient = the Seal Forge Safe (Safe v1.4.1, 2-of-2 on Polygon),
///           platform fee 5 bps (0.05%), taken only from buy-ins at finalize.
/// Usage (Polygon, after an external audit):
///   RESULTS_SIGNER=0x<fresh signer> ALLOW_POLYGON_MAINNET=1 \
///   forge script script/DeployTournamentEscrow.s.sol --rpc-url $RPC --keystore <ks> --broadcast
/// Optional env: ESCROW_OWNER, FEE_RECIPIENT (defaults to ESCROW_OWNER), FEE_BPS (default 5, max 500),
///               RESULT_DELAY (seconds, default 6 hours; at least 6 hours on Polygon mainnet),
///               ALLOW_EOA_OWNER=1 (only for local tests: skips the "owner must be a contract" check; ignored on 137),
///               ALLOW_CUSTOM_OWNER=1 (137 only: permits an owner / fee recipient other than the Seal Forge Safe),
///               BZB_TOKEN, CARDS_NFT, BLAZAR_NFT, KAGE_NFT, ASHEN_NFT (overrides refused on 137).
contract DeployTournamentEscrow is Script {
    address constant SAFE = 0x0ab735d83b522D57fBf333F39737a56Dd7F83B56;
    address constant BZB = 0x462D8d82C2B2D2DDabf7f8a93928De09d47A5807;
    address constant CARDS_NFT = 0x7a8adc62073798dF9D7E7fD856CBb30ee3ca5e8a;
    address constant BLAZAR_NFT = 0x6759b66ED009e655C25369BB2A23d3337b6F7dcE;
    address constant KAGE_NFT = 0xFD0dA17EC51b3f364e71F7AAa54E570368d03053;
    address constant ASHEN_NFT = 0x0FD14e4B3ed44230456299b53F1F879A58c3299A;
    uint16 constant DEFAULT_FEE_BPS = 5; // 0.05%
    uint64 constant DEFAULT_RESULT_DELAY = 6 hours;

    function run() external returns (TournamentEscrow escrow) {
        if (block.chainid == 137 && !vm.envOr("ALLOW_POLYGON_MAINNET", false)) revert("mainnet deploy needs ALLOW_POLYGON_MAINNET=1");
        address signer = vm.envAddress("RESULTS_SIGNER");
        address owner = vm.envOr("ESCROW_OWNER", SAFE);
        address feeRecipient = vm.envOr("FEE_RECIPIENT", owner);
        uint256 feeBpsRaw = vm.envOr("FEE_BPS", uint256(DEFAULT_FEE_BPS));
        require(feeBpsRaw <= 500, "fee above 5%");
        uint16 feeBps = uint16(feeBpsRaw);
        uint256 delayRaw = vm.envOr("RESULT_DELAY", uint256(DEFAULT_RESULT_DELAY));
        require(delayRaw <= 7 days, "result delay above 7 days");
        uint64 resultDelay = uint64(delayRaw);
        bool mainnet = block.chainid == 137;
        // The owner must be a multisig (contract), not an EOA, unless explicitly overridden for local tests.
        if (mainnet || !vm.envOr("ALLOW_EOA_OWNER", false)) require(owner.code.length > 0, "ESCROW_OWNER must be a contract (Safe); set ALLOW_EOA_OWNER=1 only for local tests");
        require(signer != owner && signer != feeRecipient, "signer must be a separate key");
        require(signer.code.length == 0, "signer must be an EOA key");
        address bzb = vm.envOr("BZB_TOKEN", BZB);
        address[] memory cards = new address[](4);
        cards[0] = vm.envOr("CARDS_NFT", CARDS_NFT);
        cards[1] = vm.envOr("BLAZAR_NFT", BLAZAR_NFT);
        cards[2] = vm.envOr("KAGE_NFT", KAGE_NFT);
        cards[3] = vm.envOr("ASHEN_NFT", ASHEN_NFT);
        if (mainnet) {
            // Pin the production wiring: immutables are permanent.
            if (!vm.envOr("ALLOW_CUSTOM_OWNER", false)) require(owner == SAFE && feeRecipient == SAFE, "owner and fee recipient must be the Seal Forge Safe");
            require(bzb == BZB && cards[0] == CARDS_NFT && cards[1] == BLAZAR_NFT && cards[2] == KAGE_NFT && cards[3] == ASHEN_NFT, "token overrides refused on 137");
            require(resultDelay >= 6 hours, "result delay below 6 hours on mainnet");
            (bool ok, bytes memory ret) = owner.staticcall(abi.encodeWithSignature("getThreshold()"));
            require(ok && ret.length == 32 && abi.decode(ret, (uint256)) >= 2, "owner Safe threshold must be >= 2");
            (ok, ret) = owner.staticcall(abi.encodeWithSignature("isOwner(address)", signer));
            require(ok && ret.length == 32 && !abi.decode(ret, (bool)), "results signer must not be a Safe owner");
        }
        vm.startBroadcast();
        escrow = new TournamentEscrow(bzb, signer, owner, cards, feeBps, feeRecipient, resultDelay);
        vm.stopBroadcast();
        // Read back every parameter.
        require(address(escrow.bzb()) == bzb, "bzb");
        require(escrow.resultsSigner() == signer, "signer");
        require(escrow.owner() == owner, "owner");
        require(escrow.feeBps() == feeBps, "fee");
        require(escrow.feeRecipient() == feeRecipient, "fee recipient");
        require(escrow.resultDelay() == resultDelay, "result delay");
        for (uint256 i = 0; i < cards.length; i++) require(escrow.cardContract(cards[i]), "cards");
        console2.log("TournamentEscrow", address(escrow));
        console2.log("owner", owner);
        console2.log("feeRecipient", feeRecipient);
        console2.log("feeBps", feeBps);
    }
}
