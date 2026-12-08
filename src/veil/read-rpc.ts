import { createPublicClient, fallback, http } from "viem";
import { polygon } from "viem/chains";

/**
 * Read-only Polygon client for balances and card ownership (never used to send).
 * The public RPC rate-limits and sometimes answers 403/429, so it falls back to a
 * second node, and the card multicall goes out in two or three requests instead of
 * fifteen, so one browser tab does not trip the limit by itself.
 */
export const READ_RPCS = ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"] as const;

export const readClient = createPublicClient({
  chain: polygon,
  transport: fallback(
    READ_RPCS.map((url) => http(url, { retryCount: 1, retryDelay: 400, timeout: 12_000 })),
    { retryCount: 1 },
  ),
  batch: { multicall: { batchSize: 32_768, wait: 0 } },
});
