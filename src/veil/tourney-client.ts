/**
 * Browser side of tournaments: API calls plus the escrow transactions a player signs.
 * Uses the game's existing wallet plumbing (playerClient / sendGame) unchanged and only
 * ever talks to the TournamentEscrow address the server advertises.
 */
import { getAddress, type Address, type Hash } from "viem";
import { playerClient } from "./connect";
import { polygonClient } from "./pol";
import { readSession } from "./session";
import { sendGame } from "./signer";
import { TOURNEY_ABI } from "./tournament-abi";
import type { ChainArgs, TourneyDetail, TourneySummary } from "./tournaments";

export type { ChainArgs, TourneyDetail, TourneySummary };
export type TourneyConfig = { paid: boolean; feeBps: number; resultDelay: number; escrow: string | null; chainId: number; bzb: string; cards: string[] };

const API = "/api/veilforge/tournament";

function token(): string | undefined {
  const session = readSession();
  return session && session.token !== "device" ? session.token : undefined;
}

async function read<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok || data.error) throw new Error(data.error || "The tournament server did not answer.");
  return data;
}

export async function tourneyConfig(): Promise<TourneyConfig> {
  return read<TourneyConfig>(await fetch(`${API}?config=1`));
}

export async function tourneyList(): Promise<{ open: TourneySummary[]; mine: TourneySummary[] }> {
  const t = token();
  return read(await fetch(`${API}?list=1${t ? `&token=${encodeURIComponent(t)}` : ""}`));
}

export async function tourneyDetail(id: string): Promise<TourneyDetail> {
  const t = token();
  return (await read<{ tournament: TourneyDetail }>(await fetch(`${API}?id=${id}${t ? `&token=${encodeURIComponent(t)}` : ""}`))).tournament;
}

export async function tourneyOp(op: string, body: Record<string, unknown>): Promise<TourneyDetail> {
  const res = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, op, token: token() }) });
  return (await read<{ tournament: TourneyDetail }>(res)).tournament;
}

export function signedIn(): boolean {
  return Boolean(token());
}

/* ------------------------------------------------------------------ chain */

const erc20 = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const erc1155 = [
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
  { type: "function", name: "isApprovedForAll", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "operator", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const ZERO = "0x0000000000000000000000000000000000000000";

async function mined(hash: Hash, from: Address) {
  const receipt = await polygonClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== "success" || receipt.from.toLowerCase() !== from.toLowerCase()) throw new Error("That transaction did not go through.");
  return receipt;
}

/** Exact-amount BzB approval for the escrow (never unlimited: the escrow holds player funds). */
export async function approveBzbExact(localKey: `0x${string}` | null, bzb: string, escrow: string, amount: bigint): Promise<Hash | null> {
  if (amount === 0n) return null;
  const { address, wallet } = await playerClient(localKey);
  const have = await polygonClient.readContract({ address: getAddress(bzb), abi: erc20, functionName: "allowance", args: [address, getAddress(escrow)] });
  if (have >= amount) return null;
  const hash = await sendGame(localKey, address, (nonce) => wallet.writeContract({ address: getAddress(bzb), abi: erc20, functionName: "approve", args: [getAddress(escrow), amount], nonce }));
  await mined(hash, address);
  return hash;
}

/** Card prizes: the escrow needs operator rights to pull the cards in createTournament (it can only pull from the caller). */
export async function approveCards(localKey: `0x${string}` | null, nfts: string[], escrow: string): Promise<number> {
  const { address, wallet } = await playerClient(localKey);
  let sent = 0;
  for (const nft of [...new Set(nfts.map((n) => n.toLowerCase()))]) {
    const ok = await polygonClient.readContract({ address: getAddress(nft), abi: erc1155, functionName: "isApprovedForAll", args: [address, getAddress(escrow)] });
    if (ok) continue;
    const hash = await sendGame(localKey, address, (nonce) => wallet.writeContract({ address: getAddress(nft), abi: erc1155, functionName: "setApprovalForAll", args: [getAddress(escrow), true], nonce }));
    await mined(hash, address);
    sent += 1;
  }
  return sent;
}

export async function createOnChain(localKey: `0x${string}` | null, escrow: string, args: ChainArgs): Promise<Hash> {
  const { address, wallet } = await playerClient(localKey);
  const c = args.config;
  const config = {
    token: getAddress(c.token),
    buyIn: BigInt(c.buyIn),
    guaranteed: BigInt(c.guaranteed),
    maxPlayers: c.maxPlayers,
    minPlayers: c.minPlayers,
    buyInsToPool: c.buyInsToPool,
    startTime: BigInt(c.startTime),
    playWindow: BigInt(c.playWindow),
    splitBps: c.splitBps,
  };
  const cards = args.cards.map((card) => ({ nft: getAddress(card.nft), id: BigInt(card.id), amount: BigInt(card.amount), place: card.place }));
  const bonuses = args.bonuses.map((b) => ({ nft: getAddress(b.nft), id: BigInt(b.id), amountEach: BigInt(b.amountEach) }));
  const value = c.token === ZERO ? BigInt(c.guaranteed) : 0n;
  await polygonClient.simulateContract({ account: address, address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "createTournament", args: [config, cards, bonuses], value });
  const hash = await sendGame(localKey, address, (nonce) =>
    wallet.writeContract({ address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "createTournament", args: [config, cards, bonuses], value, nonce }),
  );
  await mined(hash, address);
  return hash;
}

export async function joinOnChain(localKey: `0x${string}` | null, escrow: string, chainTid: string, pol: boolean, buyIn: bigint): Promise<Hash> {
  const { address, wallet } = await playerClient(localKey);
  const value = pol ? buyIn : 0n;
  await polygonClient.simulateContract({ account: address, address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "join", args: [BigInt(chainTid)], value });
  const hash = await sendGame(localKey, address, (nonce) => wallet.writeContract({ address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "join", args: [BigInt(chainTid)], value, nonce }));
  await mined(hash, address);
  return hash;
}

type Simple = "claim" | "claimTokensOnly" | "claimCards" | "claimJoinerBonus" | "claimHost" | "refund" | "reclaim" | "cancel";

export async function escrowCall(localKey: `0x${string}` | null, escrow: string, fn: Simple, chainTid: string): Promise<Hash> {
  const { address, wallet } = await playerClient(localKey);
  await polygonClient.simulateContract({ account: address, address: getAddress(escrow), abi: TOURNEY_ABI, functionName: fn, args: [BigInt(chainTid)] });
  const hash = await sendGame(localKey, address, (nonce) => wallet.writeContract({ address: getAddress(escrow), abi: TOURNEY_ABI, functionName: fn, args: [BigInt(chainTid)], nonce }));
  await mined(hash, address);
  return hash;
}

/**
 * Post the server-signed result. This starts the escrow's review window (resultDelay, 6 h on mainnet);
 * prizes are claimed with escrowCall("claim") once claimableAt has passed. finalizeAndClaim is not used:
 * with a review window it can never complete in one transaction.
 */
export async function finalizeOnly(localKey: `0x${string}` | null, escrow: string, chainTid: string, winners: string[], signature: `0x${string}`): Promise<Hash> {
  const { address, wallet } = await playerClient(localKey);
  const args = [BigInt(chainTid), winners.map((w) => getAddress(w)), signature] as const;
  await polygonClient.simulateContract({ account: address, address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "finalize", args });
  const hash = await sendGame(localKey, address, (nonce) => wallet.writeContract({ address: getAddress(escrow), abi: TOURNEY_ABI, functionName: "finalize", args, nonce }));
  await mined(hash, address);
  return hash;
}

export type MyChainState = {
  status: number; // 1 open, 2 finalized, 3 cancelled
  refundable: boolean;
  entrant: boolean;
  refunded: boolean;
  bonusClaimed: boolean;
  hostClaimed: boolean;
  placeClaimed: boolean[];
  winners: string[];
  /** Unix seconds when claims open (0 until a result is posted). */
  claimableAt: number;
  /** Places whose cards wait for claimCards (bitmask). */
  cardsPending: number;
  /** Chain time minus this device's clock, in seconds (keeps the countdown honest under clock skew). */
  clockSkew: number;
};

export async function myChainState(escrow: string, chainTid: string, me: string): Promise<MyChainState> {
  const address = getAddress(escrow);
  const id = BigInt(chainTid);
  const player = getAddress(me);
  const [full, refundable, entrant, refunded, bonusClaimed, claimableAt, cardsPending, block] = await Promise.all([
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "getTournament", args: [id] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "isRefundable", args: [id] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "isEntrant", args: [id, player] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "refunded", args: [id, player] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "bonusClaimed", args: [id, player] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "claimableAt", args: [id] }),
    polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "cardsPending", args: [id] }),
    polygonClient.getBlock({ blockTag: "latest" }),
  ]);
  const [t, split, , , winners] = full as unknown as [{ status: number; hostClaimed: boolean }, readonly number[], unknown, unknown, readonly string[]];
  const placeClaimed = await Promise.all(split.map((_, p) => polygonClient.readContract({ address, abi: TOURNEY_ABI, functionName: "placeClaimed", args: [id, BigInt(p)] }) as Promise<boolean>));
  return {
    status: Number(t.status),
    refundable: refundable as boolean,
    entrant: entrant as boolean,
    refunded: refunded as boolean,
    bonusClaimed: bonusClaimed as boolean,
    hostClaimed: t.hostClaimed,
    placeClaimed,
    winners: [...winners],
    claimableAt: Number(claimableAt as bigint),
    cardsPending: Number(cardsPending as bigint),
    clockSkew: (lastClockSkew = Number(block.timestamp) - Math.floor(Date.now() / 1000)),
  };
}

/** Seconds the chain clock runs ahead of this device, from the latest chain read (0 until one happens). */
let lastClockSkew = 0;
export function chainClockSkew(): number {
  return lastClockSkew;
}
