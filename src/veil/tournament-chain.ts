/**
 * Server-side adapter for the NEW TournamentEscrow contract. Read-only chain access
 * (receipts, views, logs) plus one EIP-712 signature for final results. It never
 * sends a transaction and never touches the existing reward, gift or card contracts.
 *
 * Configuration (all optional; without TOURNEY_ESCROW + a signer, paid tournaments
 * stay "coming soon" and free ones work fully):
 *   TOURNEY_ESCROW       escrow address
 *   TOURNEY_SIGNER_KEY   results-signer private key (0x + 64 hex), or
 *   TOURNEY_SIGNER_FILE  path to a 0600 JSON file {"key":"0x..."}
 *   TOURNEY_CHAIN_ID     default 137
 *   TOURNEY_RPC          comma-separated RPC URLs (default: the game's Polygon list)
 *   TOURNEY_FROM_BLOCK   escrow deploy block, for entrant log scans
 */
import { readFileSync } from "node:fs";
import { createPublicClient, decodeEventLog, defineChain, fallback, getAddress, http, isAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { polygonRpcUrls } from "./gift-core";
import { TOURNEY_ABI } from "./tournament-abi";

export type EscrowConfig = { escrow: Address; chainId: number; signer: PrivateKeyAccount };

let cached: { key: string; value: EscrowConfig | null } | null = null;
let clientCache: { key: string; client: PublicClient } | null = null;

function signerKey(env: Record<string, string | undefined>): Hex | null {
  const direct = env.TOURNEY_SIGNER_KEY?.trim();
  if (direct && /^0x[0-9a-fA-F]{64}$/.test(direct)) return direct as Hex;
  const file = env.TOURNEY_SIGNER_FILE?.trim();
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { key?: string };
    return parsed.key && /^0x[0-9a-fA-F]{64}$/.test(parsed.key) ? (parsed.key as Hex) : null;
  } catch {
    return null;
  }
}

/** Paid-tournament config, or null when the escrow is not configured. Never logs the key. */
export function escrowConfig(env: Record<string, string | undefined> = process.env): EscrowConfig | null {
  const raw = env.TOURNEY_ESCROW?.trim() ?? "";
  const cacheKey = `${raw}|${env.TOURNEY_CHAIN_ID ?? ""}|${env.TOURNEY_SIGNER_FILE ?? ""}|${env.TOURNEY_SIGNER_KEY ? "k" : ""}`;
  if (cached && cached.key === cacheKey) return cached.value;
  let value: EscrowConfig | null = null;
  const key = signerKey(env);
  if (isAddress(raw) && key) {
    const chainId = Number(env.TOURNEY_CHAIN_ID ?? 137);
    value = { escrow: getAddress(raw), chainId: Number.isInteger(chainId) && chainId > 0 ? chainId : 137, signer: privateKeyToAccount(key) };
  }
  cached = { key: cacheKey, value };
  return value;
}

export function escrowClient(env: Record<string, string | undefined> = process.env): PublicClient {
  const cfg = escrowConfig(env);
  const chainId = cfg?.chainId ?? 137;
  const urls = (env.TOURNEY_RPC ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => /^https?:\/\//i.test(url));
  const list = urls.length ? urls : polygonRpcUrls(env);
  const key = `${chainId}|${list.join(",")}`;
  if (clientCache?.key === key) return clientCache.client;
  const chain =
    chainId === 137 ? polygon : defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 }, rpcUrls: { default: { http: list } } });
  const client = createPublicClient({ chain, transport: fallback(list.map((url) => http(url, { timeout: 15_000, retryCount: 1 }))) }) as PublicClient;
  clientCache = { key, client };
  return client;
}

export type ChainTournament = {
  creator: Address;
  token: Address;
  buyIn: bigint;
  guaranteed: bigint;
  pool: bigint;
  maxPlayers: number;
  minPlayers: number;
  joined: number;
  buyInsToPool: boolean;
  hostClaimed: boolean;
  status: number; // 0 none, 1 open, 2 finalized, 3 cancelled
  startTime: bigint;
  playWindow: bigint;
  split: number[];
  cards: Array<{ nft: Address; id: bigint; amount: bigint; place: number }>;
  bonuses: Array<{ nft: Address; id: bigint; amountEach: bigint }>;
  winners: Address[];
};

export async function readChainTournament(chainTid: bigint, client = escrowClient(), cfg = escrowConfig(), blockNumber?: bigint): Promise<ChainTournament | null> {
  if (!cfg) return null;
  const [t, split, cards, bonuses, winners] = (await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "getTournament", args: [chainTid], ...(blockNumber === undefined ? {} : { blockNumber }) })) as unknown as [
    Omit<ChainTournament, "split" | "cards" | "bonuses" | "winners">,
    readonly number[],
    ChainTournament["cards"],
    ChainTournament["bonuses"],
    readonly Address[],
  ];
  return {
    ...t,
    maxPlayers: Number(t.maxPlayers),
    minPlayers: Number(t.minPlayers),
    joined: Number(t.joined),
    status: Number(t.status),
    split: split.map(Number),
    cards: [...cards],
    bonuses: [...bonuses],
    winners: [...winners],
  };
}

type Receipt = Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;

async function receipt(client: PublicClient, hash: Hex): Promise<Receipt | null> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await client.getTransactionReceipt({ hash });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }
  return null;
}

/** Confirms a createTournament tx from `creator` and returns the on-chain id. */
export async function verifyCreateTx(hash: Hex, creator: string, client = escrowClient(), cfg = escrowConfig()): Promise<{ ok: true; chainTid: bigint; block: bigint } | { ok: false; error: string }> {
  if (!cfg) return { ok: false, error: "Paid tournaments are not live yet." };
  const got = await receipt(client, hash);
  if (!got) return { ok: false, error: "That transaction is not mined yet. Try again in a moment." };
  if (got.status !== "success") return { ok: false, error: "That transaction failed on chain." };
  if (got.from.toLowerCase() !== creator.toLowerCase()) return { ok: false, error: "That transaction was sent by another wallet." };
  for (const log of got.logs) {
    if (log.address.toLowerCase() !== cfg.escrow.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: TOURNEY_ABI, data: log.data, topics: log.topics });
      if (event.eventName === "TournamentCreated" && event.args.creator.toLowerCase() === creator.toLowerCase()) return { ok: true, chainTid: event.args.id, block: got.blockNumber };
    } catch {
      /* not ours */
    }
  }
  return { ok: false, error: "That transaction did not create a tournament." };
}

/** Confirms a join tx: a Joined(id, player) log from the escrow in a successful receipt. */
export async function verifyJoinTx(hash: Hex, chainTid: bigint, player: string, client = escrowClient(), cfg = escrowConfig()): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!cfg) return { ok: false, error: "Paid tournaments are not live yet." };
  const got = await receipt(client, hash);
  if (!got) return { ok: false, error: "That transaction is not mined yet. Try again in a moment." };
  if (got.status !== "success") return { ok: false, error: "That join failed on chain." };
  for (const log of got.logs) {
    if (log.address.toLowerCase() !== cfg.escrow.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: TOURNEY_ABI, data: log.data, topics: log.topics });
      if (event.eventName === "Joined" && event.args.id === chainTid && event.args.player.toLowerCase() === player.toLowerCase()) return { ok: true };
    } catch {
      /* not ours */
    }
  }
  return { ok: false, error: "That transaction did not join this tournament from your wallet." };
}

export async function isEntrantOnChain(chainTid: bigint, player: string, client = escrowClient(), cfg = escrowConfig(), blockNumber?: bigint): Promise<boolean> {
  if (!cfg || !isAddress(player)) return false;
  return (await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "isEntrant", args: [chainTid, getAddress(player)], ...(blockNumber === undefined ? {} : { blockNumber }) })) as boolean;
}

/** Blocks behind the head treated as settled when the RPC does not serve the "finalized" tag. */
export const SETTLE_DEPTH = 128n;

/** A block that will not be reorged away: the RPC's "finalized" block, else head minus SETTLE_DEPTH. */
export async function settledBlock(client: PublicClient): Promise<{ number: bigint; timestamp: bigint }> {
  try {
    const block = await client.getBlock({ blockTag: "finalized" });
    if (block.number !== null) return { number: block.number, timestamp: block.timestamp };
  } catch {
    /* tag unsupported: fall back to a fixed depth */
  }
  const head = await client.getBlockNumber();
  const block = await client.getBlock({ blockNumber: head > SETTLE_DEPTH ? head - SETTLE_DEPTH : 0n });
  return { number: block.number ?? 0n, timestamp: block.timestamp };
}

/** Every wallet that joined on chain (source of truth when seeding a paid bracket). */
export async function chainEntrants(
  chainTid: bigint,
  opts: { known?: string[]; fromBlock?: bigint | null } = {},
  env: Record<string, string | undefined> = process.env,
  client = escrowClient(env),
  cfg = escrowConfig(env),
): Promise<string[]> {
  if (!cfg) return [];
  // Read the entrant set only from a settled block whose timestamp is past startTime: joins close on chain at
  // startTime, so from that block on the set can no longer change. Reading "latest" from a lagging RPC could
  // miss a last-second join, seat a bracket without that paid entrant, and sign a result they cannot win.
  const head = await settledBlock(client);
  // The settled block can sit BEFORE the create tx (a "finalized" tag that lags, head - depth on a young fork, or a
  // tournament created minutes before its start). There, getTournament returns the zero struct: startTime 0 passes
  // the time check and joined 0 matches an empty scan, which used to read as "0 entrants" and refund a full
  // tournament as underfilled. Treat both as "not settled yet" (retry), never as an empty tournament.
  if (opts.fromBlock && head.number < opts.fromBlock) throw new Error("joins are not settled on chain yet (settled block precedes the create tx)");
  const onChain = await readChainTournament(chainTid, client, cfg, head.number);
  if (!onChain) throw new Error("tournament not found on chain");
  if (onChain.status === 0 || onChain.startTime === 0n) throw new Error("joins are not settled on chain yet (tournament absent at the settled block)");
  if (head.timestamp < onChain.startTime) throw new Error("joins are not settled on chain yet");
  const known = (opts.known ?? []).map((w) => w.toLowerCase());
  if (known.length === onChain.joined) {
    const checks = await Promise.all(known.map((w) => isEntrantOnChain(chainTid, w, client, cfg, head.number)));
    if (checks.every(Boolean)) return known;
  }
  const floor = env.TOURNEY_FROM_BLOCK && /^\d+$/.test(env.TOURNEY_FROM_BLOCK) ? BigInt(env.TOURNEY_FROM_BLOCK) : 0n;
  const from = opts.fromBlock && opts.fromBlock > floor ? opts.fromBlock : floor;
  const latest = head.number;
  const step = 9_000n;
  const out = new Set<string>();
  const event = TOURNEY_ABI.find((item) => item.type === "event" && item.name === "Joined")!;
  for (let start = from; start <= latest; start += step + 1n) {
    const end = start + step > latest ? latest : start + step;
    const logs = await client.getLogs({ address: cfg.escrow, event: event as never, args: { id: chainTid } as never, fromBlock: start, toBlock: end });
    for (const log of logs as Array<{ args: { player?: string } }>) if (log.args.player) out.add(log.args.player.toLowerCase());
  }
  if (out.size !== onChain.joined) throw new Error(`entrant scan found ${out.size} of ${onChain.joined} joins`);
  return [...out];
}

export const RESULT_TYPES = {
  Result: [
    { name: "tournamentId", type: "uint256" },
    { name: "winners", type: "address[]" },
  ],
} as const;

/** EIP-712 result signature, bound to chain id, escrow address, tournament id and the ordered winners. */
export async function signResult(chainTid: bigint, winners: string[], cfg = escrowConfig()): Promise<Hex | null> {
  if (!cfg) return null;
  return cfg.signer.signTypedData({
    domain: { name: "SealForgeTournaments", version: "1", chainId: cfg.chainId, verifyingContract: cfg.escrow },
    types: RESULT_TYPES,
    primaryType: "Result",
    message: { tournamentId: chainTid, winners: winners.map((w) => getAddress(w)) },
  });
}

/** The escrow's platform fee in basis points (immutable on chain, so cached once read). */
let feeCache: number | null = null;
export async function escrowFeeBps(client = escrowClient(), cfg = escrowConfig()): Promise<number | null> {
  if (!cfg) return null;
  if (feeCache !== null) return feeCache;
  try {
    feeCache = Number(await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "feeBps" }));
    return feeCache;
  } catch {
    return null;
  }
}

/** True when the on-chain resultsSigner is our key (checked before advertising paid tournaments). */
let signerOk: { at: number; ok: boolean } | null = null;
export async function signerMatches(client = escrowClient(), cfg = escrowConfig(), force = false): Promise<boolean> {
  if (!cfg) return false;
  // 60 s so a Safe rotation pauses paid sign-ups within a minute; creates force a fresh read.
  if (!force && signerOk && Date.now() - signerOk.at < 60_000) return signerOk.ok;
  try {
    const onChain = (await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "resultsSigner" })) as Address;
    signerOk = { at: Date.now(), ok: onChain.toLowerCase() === cfg.signer.address.toLowerCase() };
  } catch {
    signerOk = { at: Date.now() - 50_000, ok: false };
  }
  return signerOk.ok;
}

/** Bound-signer + claim window for one tournament (drives the server's refund/sign decisions). */
export type BoundState = {
  status: number;
  vetoed: boolean;
  claimableAt: number;
  boundSigner: Address;
  boundOurs: boolean;
  boundRetired: boolean;
};

const stateCache = new Map<string, { at: number; value: BoundState | null }>();
const STATE_TTL_MS = 8_000;

/** Read status / claimableAt / signerOf / retiredSigner. Cached briefly so a public GET does not hammer the RPC (L-5). */
export async function readBoundState(chainTid: bigint, client = escrowClient(), cfg = escrowConfig(), force = false): Promise<BoundState | null> {
  if (!cfg) return null;
  const key = `${cfg.escrow}:${chainTid}`;
  const hit = stateCache.get(key);
  if (!force && hit && Date.now() - hit.at < STATE_TTL_MS) return hit.value;
  try {
    const [full, claimableAt, boundSigner] = await Promise.all([
      client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "getTournament", args: [chainTid] }),
      client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "claimableAt", args: [chainTid] }),
      client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "signerOf", args: [chainTid] }),
    ]);
    const t = (full as unknown as [{ status: number; hostClaimed: boolean }, unknown, unknown, unknown, readonly Address[]])[0];
    const status = Number(t.status);
    const claimable = Number(claimableAt as bigint);
    const bound = getAddress(boundSigner as Address);
    const retired = (await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "retiredSigner", args: [bound] })) as boolean;
    // A Cancelled tournament whose claimableAt was set came from a veto (finalize booked the delay, then veto zeroed the pool).
    const value: BoundState = {
      status,
      vetoed: status === 3 && claimable > 0,
      claimableAt: claimable,
      boundSigner: bound,
      boundOurs: bound.toLowerCase() === cfg.signer.address.toLowerCase(),
      boundRetired: retired,
    };
    stateCache.set(key, { at: Date.now(), value });
    return value;
  } catch {
    stateCache.set(key, { at: Date.now() - STATE_TTL_MS + 1_000, value: null });
    return null;
  }
}

/** Config-level chain reads that a public GET would otherwise re-fire every time. */
let configCache: { at: number; fee: number | null; signerOk: boolean; delay: number } | null = null;
let delayCache: number | null = null;

/** The escrow's review window between finalize and claims (immutable, so read once). */
export async function escrowResultDelay(client = escrowClient(), cfg = escrowConfig()): Promise<number | null> {
  if (!cfg) return null;
  if (delayCache !== null) return delayCache;
  try {
    delayCache = Number(await client.readContract({ address: cfg.escrow, abi: TOURNEY_ABI, functionName: "resultDelay" }));
    return delayCache;
  } catch {
    return null;
  }
}
const CONFIG_TTL_MS = 60_000;

/** Fee, review window and whether our key is the escrow's signer. Fee figures apply even while paid
 *  sign-ups are paused, so existing tournaments keep showing the real (net-of-fee) pool. */
export async function paidConfigSnapshot(force = false): Promise<{ feeBps: number; resultDelay: number; signerOk: boolean } | null> {
  const cfg = escrowConfig();
  if (!cfg) return null;
  if (!force && configCache && Date.now() - configCache.at < CONFIG_TTL_MS) {
    return { feeBps: configCache.fee ?? 0, resultDelay: configCache.delay, signerOk: configCache.signerOk };
  }
  const [fee, ok, delay] = await Promise.all([escrowFeeBps(), signerMatches(undefined, undefined, force), escrowResultDelay()]);
  configCache = { at: Date.now(), fee, signerOk: ok, delay: delay ?? 0 };
  return { feeBps: fee ?? 0, resultDelay: delay ?? 0, signerOk: ok };
}
