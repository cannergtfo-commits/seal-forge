/**
 * Tournament storage and lifecycle (off-chain). Takes the SQL client so the rules can
 * be tested against PGLite. Chain access is injected by the route (tournament-chain.ts),
 * so nothing in here reads or writes the blockchain.
 */
import { randomBytes, randomInt } from "node:crypto";
import type { Sql } from "@/lib/db";
import { CARD_MAP } from "./cards";
import { BZB } from "./deployed";
import {
  MAX_OPEN_PER_CREATOR,
  cardContract,
  championOf,
  drawBracket,
  matchKey,
  placements,
  poolOf,
  resolveBracket,
  rng,
  roundsOf,
  tableCode,
  timeoutResult,
  validateDraft,
  type BracketMatch,
  type CardPrize,
  type DraftInput,
  type JoinerBonus,
  type Result,
  type Slot,
  type TourneyToken,
  type Via,
} from "./tournament-core";

export type TourneyStatus = "pending" | "open" | "running" | "done" | "cancelled" | "refund";

type Row = {
  id: string;
  name: string;
  creator: string;
  token: TourneyToken;
  buy_in: string;
  guaranteed: string;
  buyins_to_pool: boolean;
  size: number;
  size_mode: string;
  min_players: number;
  split: string;
  card_prizes: string;
  joiner_bonus: string;
  start_at: unknown;
  play_hours: number;
  no_show_minutes: number;
  status: TourneyStatus;
  note: string;
  chain_id: number | null;
  escrow: string | null;
  chain_tid: string | null;
  create_tx: string | null;
  create_block: string | null;
  seed: string | null;
  round1: string | null;
  winners: string | null;
  result_sig: string | null;
  claimable_at: unknown;
  created_at: unknown;
};

type PlayerRow = { wallet: string; name: string; join_tx: string | null; joined_at: unknown };
type MatchRow = {
  round: number;
  slot: number;
  winner: string | null;
  via: string | null;
  ready_at: unknown;
  a_seen: unknown;
  b_seen: unknown;
  room_id: string | null;
  live_at: unknown;
};

export type ChainArgs = {
  config: {
    token: `0x${string}`;
    buyIn: string;
    guaranteed: string;
    maxPlayers: number;
    minPlayers: number;
    buyInsToPool: boolean;
    startTime: number;
    playWindow: number;
    splitBps: number[];
  };
  cards: Array<{ nft: `0x${string}`; id: number; amount: number; place: number }>;
  bonuses: Array<{ nft: `0x${string}`; id: number; amountEach: number }>;
};

export type TourneySummary = {
  id: string;
  name: string;
  creator: string;
  creatorName: string;
  token: TourneyToken;
  buyIn: string;
  guaranteed: string;
  buyInsToPool: boolean;
  pool: string;
  size: number;
  sizeMode: string;
  minPlayers: number;
  joined: number;
  split: number[];
  cardPrizes: Array<CardPrize & { name: string }>;
  joinerBonus: Array<JoinerBonus & { name: string }>;
  startAt: string;
  playHours: number;
  status: TourneyStatus;
  note: string;
  chainTid: string | null;
  escrow: string | null;
  chainId: number | null;
  /** Paid, finalized on chain: when winners can claim (ISO). Before that the owner may veto into refunds. */
  claimableAt: string | null;
};

export type BracketView = Array<
  Array<{
    round: number;
    slot: number;
    a: { wallet: string; name: string } | null | undefined;
    b: { wallet: string; name: string } | null | undefined;
    state: BracketMatch["state"];
    winner: string | null | undefined;
    via: Via | null;
    live: boolean;
    readyAt: string | null;
  }>
>;

export type TourneyDetail = TourneySummary & {
  players: Array<{ wallet: string; name: string }>;
  bracket: BracketView | null;
  winners: string[] | null;
  resultSig: string | null;
  you: {
    joined: boolean;
    creator: boolean;
    match: { round: number; slot: number; rival: { wallet: string; name: string }; readyAt: string | null; live: boolean; deadline: string | null } | null;
    place: number | null;
    out: boolean;
  } | null;
  chainArgs: ChainArgs | null;
};

const lower = (wallet: string) => wallet.toLowerCase();

/** Platform fee (bps) of the configured escrow, taken from buy-ins at payout. Set by the route from the chain. */
let platformFeeBps = 0;
export function setPlatformFeeBps(bps: number): void {
  if (Number.isInteger(bps) && bps >= 0 && bps <= 500) platformFeeBps = bps;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function ms(value: unknown): number | null {
  const text = iso(value);
  return text ? Date.parse(text) : null;
}

function json<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function newId(): string {
  return `tn${randomBytes(6).toString("hex")}`;
}

/* ------------------------------------------------------------------ per-tournament lock */

/**
 * Critical sections run under two locks: an in-process promise chain (cheap, orders calls within one
 * server) and a DB lease row (veil_tournament_locks), so several server processes sharing the database
 * never run the same tournament's start/seed/finish/sign/join concurrently (L-6). State changes inside
 * are also compare-and-set (`where status = ... returning`), so even a lost lease cannot double-apply.
 */
const LEASE_MS = 120_000;
const HOLDER = randomBytes(6).toString("hex");
let leaseSeq = 0;

export class TourneyBusy extends Error {
  constructor() {
    super("That tournament is busy. Try again in a moment.");
  }
}

// Expiry is written and compared on the DATABASE clock (now()), so a process with a skewed wall clock can neither
// write an already-expired lease nor steal a live one early (round-2 hardening).
async function withLease<T>(sql: Sql, id: string, job: () => Promise<T>): Promise<T> {
  const holder = `${HOLDER}:${(leaseSeq += 1)}`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const got = await sql<{ holder: string }>`insert into veil_tournament_locks (id, holder, expires_at)
        values (${id}, ${holder}, now() + make_interval(secs => ${LEASE_MS / 1000}))
      on conflict (id) do update set holder = excluded.holder, expires_at = excluded.expires_at
        where veil_tournament_locks.expires_at < now()
      returning holder`;
    if (got[0]?.holder === holder) {
      try {
        return await job();
      } finally {
        await sql`delete from veil_tournament_locks where id = ${id} and holder = ${holder}`.catch(() => undefined);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50 + attempt * 25, 500)));
  }
  throw new TourneyBusy();
}

const locks = new Map<string, Promise<unknown>>();
function locked<T>(sql: Sql, id: string, critical: () => Promise<T>): Promise<T> {
  const job = () => withLease(sql, id, critical);
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.then(job, job);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return run;
}

/* ------------------------------------------------------------------ create */

export type CreateResult = { ok: true; id: string; chainArgs: ChainArgs | null } | { ok: false; error: string };

export function chainArgsOf(row: Pick<Row, "token" | "buy_in" | "guaranteed" | "size" | "min_players" | "buyins_to_pool" | "start_at" | "play_hours" | "split" | "card_prizes" | "joiner_bonus">): ChainArgs | null {
  if (row.token === "free") return null;
  const prizes = json<CardPrize[]>(row.card_prizes, []);
  const bonus = json<JoinerBonus[]>(row.joiner_bonus, []);
  const card = (id: string) => {
    const def = CARD_MAP.get(id)!;
    return { nft: cardContract(def) as `0x${string}`, id: def.tokenId };
  };
  return {
    config: {
      token: row.token === "pol" ? "0x0000000000000000000000000000000000000000" : (BZB as `0x${string}`),
      buyIn: row.buy_in,
      guaranteed: row.guaranteed,
      maxPlayers: row.size,
      minPlayers: row.min_players,
      buyInsToPool: row.buyins_to_pool,
      startTime: Math.floor((ms(row.start_at) ?? 0) / 1000),
      playWindow: row.play_hours * 3600,
      splitBps: json<number[]>(row.split, [10_000]),
    },
    cards: prizes.map((p) => ({ ...card(p.card), amount: p.amount, place: p.place })),
    bonuses: bonus.map((b) => ({ ...card(b.card), amountEach: b.amountEach })),
  };
}

export async function createTournament(
  sql: Sql,
  wallet: string,
  input: DraftInput,
  opts: { paid: { escrow: string; chainId: number } | null; now?: number; rand?: () => number },
): Promise<CreateResult> {
  const checked = validateDraft(input, opts.rand);
  if (!checked.ok) return checked;
  const draft = checked.draft;
  if (draft.token !== "free" && !opts.paid) return { ok: false, error: "Paid tournaments are coming soon. Free tournaments are open now." };
  const creator = lower(wallet);
  const live = await sql<{ n: number }>`select count(*)::int as n from veil_tournaments where creator = ${creator} and status in ('pending','open','running')`;
  if ((live[0]?.n ?? 0) >= MAX_OPEN_PER_CREATOR) return { ok: false, error: `You can run ${MAX_OPEN_PER_CREATOR} tournaments at a time.` };
  const now = opts.now ?? Date.now();
  // Whole minutes so the on-chain startTime matches exactly.
  const startAt = new Date(Math.ceil((now + draft.startInMinutes * 60_000) / 60_000) * 60_000);
  const id = newId();
  const status: TourneyStatus = draft.token === "free" ? "open" : "pending";
  await sql`insert into veil_tournaments
      (id, name, creator, token, buy_in, guaranteed, buyins_to_pool, size, size_mode, min_players, split, card_prizes, joiner_bonus, start_at, play_hours, status, chain_id, escrow)
    values (${id}, ${draft.name}, ${creator}, ${draft.token}, ${draft.buyIn.toString()}, ${draft.guaranteed.toString()}, ${draft.buyInsToPool}, ${draft.size}, ${draft.sizeMode},
      ${draft.minPlayers}, ${JSON.stringify(draft.split)}, ${JSON.stringify(draft.cardPrizes)}, ${JSON.stringify(draft.joinerBonus)}, ${startAt.toISOString()}, ${draft.playHours}, ${status},
      ${opts.paid && draft.token !== "free" ? opts.paid.chainId : null}, ${opts.paid && draft.token !== "free" ? lower(opts.paid.escrow) : null})`;
  const row = await rowOf(sql, id);
  return { ok: true, id, chainArgs: row ? chainArgsOf(row) : null };
}

/** Does the on-chain tournament carry exactly the draft's terms? */
export function chainMatches(
  args: ChainArgs,
  chain: {
    creator: string;
    token: string;
    buyIn: bigint;
    guaranteed: bigint;
    maxPlayers: number;
    minPlayers: number;
    buyInsToPool: boolean;
    startTime: bigint;
    playWindow: bigint;
    status: number;
    split: number[];
    cards: Array<{ nft: string; id: bigint; amount: bigint; place: number }>;
    bonuses: Array<{ nft: string; id: bigint; amountEach: bigint }>;
  },
  creator: string,
): boolean {
  const c = args.config;
  if (lower(chain.creator) !== lower(creator) || chain.status !== 1) return false;
  if (lower(chain.token) !== lower(c.token) || chain.buyIn !== BigInt(c.buyIn) || chain.guaranteed !== BigInt(c.guaranteed)) return false;
  if (chain.maxPlayers !== c.maxPlayers || chain.minPlayers !== c.minPlayers || chain.buyInsToPool !== c.buyInsToPool) return false;
  if (chain.startTime !== BigInt(c.startTime) || chain.playWindow !== BigInt(c.playWindow)) return false;
  if (chain.split.join() !== c.splitBps.join()) return false;
  if (chain.cards.length !== args.cards.length || chain.bonuses.length !== args.bonuses.length) return false;
  const cardsOk = args.cards.every((card, i) => {
    const got = chain.cards[i]!;
    return lower(got.nft) === lower(card.nft) && got.id === BigInt(card.id) && got.amount === BigInt(card.amount) && Number(got.place) === card.place;
  });
  const bonusOk = args.bonuses.every((bonus, i) => {
    const got = chain.bonuses[i]!;
    return lower(got.nft) === lower(bonus.nft) && got.id === BigInt(bonus.id) && got.amountEach === BigInt(bonus.amountEach);
  });
  return cardsOk && bonusOk;
}

export async function confirmCreate(sql: Sql, id: string, wallet: string, chainTid: bigint, txHash: string, block?: bigint): Promise<{ ok: true } | { ok: false; error: string }> {
  return locked(sql, id, async () => {
    const row = await rowOf(sql, id);
    if (!row || row.creator !== lower(wallet)) return { ok: false, error: "That tournament is not yours." };
    if (row.status !== "pending") return row.chain_tid === chainTid.toString() ? { ok: true } : { ok: false, error: "That tournament is already confirmed." };
    const linked = { ok: false as const, error: "That on-chain tournament is already linked." };
    const taken = await sql<{ id: string }>`select id from veil_tournaments where chain_id is not distinct from ${row.chain_id} and escrow = ${row.escrow} and chain_tid = ${chainTid.toString()}`;
    if (taken.length) return linked;
    try {
      const done = await sql<{ id: string }>`update veil_tournaments set status = 'open', chain_tid = ${chainTid.toString()}, create_tx = ${lower(txHash)}, create_block = ${block === undefined ? null : block.toString()}, updated_at = now()
        where id = ${id} and status = 'pending' returning id`;
      if (!done.length) return { ok: false, error: "That tournament is already confirmed." };
    } catch (error) {
      // The unique (chain_id, escrow, chain_tid) index is the final word if another process linked it first.
      if (String((error as { code?: string }).code ?? "") === "23505" || /unique|duplicate/i.test(String(error))) return linked;
      throw error;
    }
    return { ok: true };
  });
}

/* ------------------------------------------------------------------ join / leave / cancel */

export async function joinTournament(
  sql: Sql,
  id: string,
  wallet: string,
  name: string,
  opts: { joinTx?: string | null; now?: number; chainVerified?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  return locked(sql, id, async () => {
    const row = await rowOf(sql, id);
    if (!row) return { ok: false, error: "That tournament is gone." };
    const now = opts.now ?? Date.now();
    const me = lower(wallet);
    const already = await sql<{ wallet: string }>`select wallet from veil_tournament_players where tournament_id = ${id} and wallet = ${me}`;
    if (already.length) return { ok: true };
    if (row.status !== "open") return { ok: false, error: "Sign-ups are closed." };
    if (row.token !== "free" && !opts.chainVerified) return { ok: false, error: "Pay the buy-in on chain first." };
    // A verified on-chain join is honored even in the last seconds: the escrow already took the buy-in.
    if (!opts.chainVerified && now >= (ms(row.start_at) ?? 0)) return { ok: false, error: "Sign-ups are closed." };
    // Capacity check and insert in one statement (the lease already serializes processes).
    const added = await sql<{ wallet: string }>`insert into veil_tournament_players (tournament_id, wallet, name, join_tx)
        select ${id}, ${me}, ${name.slice(0, 40)}, ${opts.joinTx ? lower(opts.joinTx) : null}
        where (select count(*) from veil_tournament_players where tournament_id = ${id}) < ${row.size}
      on conflict do nothing returning wallet`;
    if (!added.length) {
      const again = await sql<{ wallet: string }>`select wallet from veil_tournament_players where tournament_id = ${id} and wallet = ${me}`;
      return again.length ? { ok: true } : { ok: false, error: "The bracket is full." };
    }
    return { ok: true };
  });
}

export async function leaveTournament(sql: Sql, id: string, wallet: string, now = Date.now()): Promise<{ ok: true } | { ok: false; error: string }> {
  return locked(sql, id, async () => {
    const row = await rowOf(sql, id);
    if (!row) return { ok: false, error: "That tournament is gone." };
    if (row.token !== "free") return { ok: false, error: "Paid entries are held by the escrow. They refund only if the tournament is cancelled or does not fill." };
    if (row.status !== "open" || now >= (ms(row.start_at) ?? 0)) return { ok: false, error: "The tournament already started." };
    await sql`delete from veil_tournament_players where tournament_id = ${id} and wallet = ${lower(wallet)}`;
    return { ok: true };
  });
}

/** Free tournaments: the creator cancels before start. Paid ones: the route passes chainCancelled after reading the escrow. */
export async function cancelTournament(sql: Sql, id: string, wallet: string, opts: { now?: number; chainCancelled?: boolean } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  return locked(sql, id, async () => {
    const row = await rowOf(sql, id);
    if (!row || row.creator !== lower(wallet)) return { ok: false, error: "Only the host can cancel." };
    if (row.status === "pending") {
      await sql`update veil_tournaments set status = 'cancelled', note = 'not-created', updated_at = now() where id = ${id}`;
      return { ok: true };
    }
    if (row.token !== "free") {
      if (!opts.chainCancelled) return { ok: false, error: "Cancel on chain first, so the escrow opens refunds." };
      await sql`update veil_tournaments set status = 'refund', note = 'cancelled', updated_at = now() where id = ${id}`;
      return { ok: true };
    }
    if (row.status !== "open" || (opts.now ?? Date.now()) >= (ms(row.start_at) ?? 0)) return { ok: false, error: "The tournament already started." };
    await sql`update veil_tournaments set status = 'cancelled', note = 'cancelled', updated_at = now() where id = ${id}`;
    return { ok: true };
  });
}

/* ------------------------------------------------------------------ lifecycle */

/** What the escrow says about one tournament (read by tournament-chain.ts, cached by the caller). */
export type ChainView = {
  status: number; // 1 open, 2 finalized, 3 cancelled (incl. vetoed)
  vetoed: boolean; // cancelled after a result was posted (owner veto)
  claimableAt: number; // unix seconds; 0 when not finalized
  boundOurs: boolean; // signerOf(id) is this server's results key
  boundRetired: boolean; // signerOf(id) was rotated away: refunds only
};

export type TickHooks = {
  now?: number;
  /** Paid: every wallet the escrow holds a buy-in for. Throw to postpone the start. */
  entrants?: (row: { chainTid: string; known: string[]; createBlock: string | null }) => Promise<string[]>;
  /** Paid: EIP-712 result signature over the ordered winners. Only called when chainState says the bound signer is ours. */
  sign?: (row: { chainTid: string }, winners: string[]) => Promise<string | null>;
  /** Paid: the escrow's view of this tournament (status, veto, bound signer). Required before signing. */
  chainState?: (row: { chainTid: string }) => Promise<ChainView | null>;
  rand?: () => number;
  names?: (wallets: string[]) => Promise<Map<string, string>>;
};

async function rowOf(sql: Sql, id: string): Promise<Row | null> {
  const rows = await sql<Row>`select * from veil_tournaments where id = ${id}`;
  return rows[0] ?? null;
}

async function playersOf(sql: Sql, id: string): Promise<PlayerRow[]> {
  return sql<PlayerRow>`select wallet, name, join_tx, joined_at from veil_tournament_players where tournament_id = ${id} order by joined_at, wallet`;
}

async function matchRows(sql: Sql, id: string): Promise<MatchRow[]> {
  return sql<MatchRow>`select round, slot, winner, via, ready_at, a_seen, b_seen, room_id, live_at from veil_tournament_matches where tournament_id = ${id}`;
}

function resultsOf(rows: MatchRow[]): Map<string, Result> {
  const out = new Map<string, Result>();
  for (const row of rows) if (row.winner) out.set(matchKey(row.round, row.slot), { winner: row.winner, via: (row.via ?? "play") as Via });
  return out;
}

/** Advance one tournament: start, byes, no-shows, finish, sign. Safe to call on every read. */
export function tick(sql: Sql, id: string, hooks: TickHooks = {}): Promise<void> {
  return locked(sql, id, () => tickLocked(sql, id, hooks));
}

async function tickLocked(sql: Sql, id: string, hooks: TickHooks): Promise<void> {
  const now = hooks.now ?? Date.now();
  const row = await rowOf(sql, id);
  if (!row) return;
  const startAt = ms(row.start_at) ?? 0;
  const paid = row.token !== "free";

  if (row.status === "pending") {
    if (now >= startAt || now - (ms(row.created_at) ?? now) > 30 * 60_000) {
      await sql`update veil_tournaments set status = 'cancelled', note = 'not-created', updated_at = now() where id = ${id} and status = 'pending'`;
    }
    return;
  }

  let view: ChainView | null = null;
  if (paid && row.chain_tid && hooks.chainState && (row.status === "open" || row.status === "running" || row.status === "done")) {
    view = await hooks.chainState({ chainTid: row.chain_tid }).catch(() => null);
    if (view && (await reconcile(sql, row, view, now))) return;
  }

  if (row.status === "open" && now >= startAt) {
    let wallets = (await playersOf(sql, id)).map((p) => p.wallet);
    if (paid && hooks.entrants && row.chain_tid) {
      let onChain: string[];
      try {
        onChain = (await hooks.entrants({ chainTid: row.chain_tid, known: wallets, createBlock: row.create_block })).map(lower);
      } catch {
        return; // chain unreadable: postpone the start, the escrow window protects everyone
      }
      const known = new Set(wallets);
      const names = hooks.names ? await hooks.names(onChain.filter((w) => !known.has(w))) : new Map<string, string>();
      for (const wallet of onChain) {
        if (known.has(wallet)) continue;
        await sql`insert into veil_tournament_players (tournament_id, wallet, name) values (${id}, ${wallet}, ${names.get(wallet) ?? wallet.slice(0, 8)}) on conflict do nothing`;
      }
      // Only on-chain entrants can win a paid bracket.
      const chainSet = new Set(onChain);
      // Fail-safe (round-2 flake): every paid player row was verified on chain (join tx log or isEntrant), and an
      // escrow join cannot be undone while the tournament is open. If the chain set would underfill the bracket while
      // verified joiners are missing from it, the read is uncertain (e.g. a settled block from before the joins), so
      // postpone instead of refunding. A lone ghost row is still dropped when the chain set fills the bracket. Past
      // the play window the escrow refunds every entrant on its own, so the row follows it.
      if (onChain.length < row.min_players && wallets.some((w) => !chainSet.has(lower(w)))) {
        if (now >= startAt + row.play_hours * 3_600_000) {
          await sql`update veil_tournaments set status = 'refund', note = 'expired', updated_at = now() where id = ${id} and status = 'open'`;
        }
        return;
      }
      wallets = [...new Set([...wallets, ...onChain])].filter((w) => chainSet.has(w));
    }
    if (wallets.length < row.min_players) {
      await sql`update veil_tournaments set status = ${paid ? "refund" : "cancelled"}, note = 'underfilled', updated_at = now() where id = ${id} and status = 'open'`;
      return;
    }
    const seed = hooks.rand ? Math.floor(hooks.rand() * 2 ** 32) : randomInt(0, 2 ** 32 - 1);
    const pairs = drawBracket(wallets.sort(), row.size, rng(seed));
    const seeded = await sql<{ id: string }>`update veil_tournaments set status = 'running', seed = ${String(seed)}, round1 = ${JSON.stringify(pairs)}, updated_at = now()
      where id = ${id} and status = 'open' returning id`;
    if (!seeded.length) return; // another process moved it first: re-read on the next tick
    row.status = "running";
    row.round1 = JSON.stringify(pairs);
  }

  if (row.status === "running") {
    if (now >= startAt + row.play_hours * 3_600_000) {
      await sql`update veil_tournaments set status = ${paid ? "refund" : "cancelled"}, note = 'expired', updated_at = now() where id = ${id} and status = 'running'`;
      return;
    }
    const round1 = json<Array<[Slot, Slot]>>(row.round1, []);
    for (let pass = 0; pass <= roundsOf(row.size) + 1; pass += 1) {
      const rows = await matchRows(sql, id);
      const byKey = new Map(rows.map((m) => [matchKey(m.round, m.slot), m]));
      const bracket = resolveBracket(round1, resultsOf(rows));
      let changed = false;
      for (const match of bracket.flat()) {
        if (match.state !== "ready") continue;
        const stored = byKey.get(matchKey(match.round, match.slot));
        if (!stored || !stored.ready_at) {
          await sql`insert into veil_tournament_matches (tournament_id, round, slot, ready_at) values (${id}, ${match.round}, ${match.slot}, ${new Date(now).toISOString()})
            on conflict (tournament_id, round, slot) do update set ready_at = coalesce(veil_tournament_matches.ready_at, excluded.ready_at)`;
          continue;
        }
        const verdict = timeoutResult(
          match,
          { readyAt: ms(stored.ready_at)!, aSeen: ms(stored.a_seen), bSeen: ms(stored.b_seen), liveAt: stored.room_id ? ms(stored.live_at) : null },
          now,
          round1,
          row.no_show_minutes,
        );
        if (verdict) {
          await sql`update veil_tournament_matches set winner = ${verdict.winner}, via = ${verdict.via}, done_at = now() where tournament_id = ${id} and round = ${match.round} and slot = ${match.slot} and winner is null`;
          changed = true;
        }
      }
      const champion = championOf(bracket);
      if (champion) {
        const places = placements(bracket, round1).slice(0, json<number[]>(row.split, [10_000]).length);
        const finished = await sql<{ winners: string }>`update veil_tournaments set status = 'done', winners = ${JSON.stringify(places)}, updated_at = now()
          where id = ${id} and status = 'running' returning winners`;
        if (!finished.length) return; // already finished elsewhere: never re-derive winners
        row.status = "done";
        row.winners = finished[0]!.winners;
        break;
      }
      if (!changed) break;
    }
  }

  // Sign once, and only while the escrow still binds this tournament to OUR results key (M-2): after a
  // rotation the tournament belongs to nobody and refunds; a new key must never be able to post it.
  if (row.status === "done" && paid && row.chain_tid && hooks.sign && !row.result_sig && view && view.status === 1 && view.boundOurs && !view.boundRetired) {
    const winners = json<string[]>(row.winners, []);
    const sig = await hooks.sign({ chainTid: row.chain_tid }, winners).catch(() => null);
    if (sig) await sql`update veil_tournaments set result_sig = ${sig}, updated_at = now() where id = ${id} and status = 'done' and result_sig is null`;
  }
}

/**
 * Paid tournaments follow the escrow: a cancel, an owner veto or a retired bound signer all mean refunds,
 * and a posted result records when claims open. Returns true when the tournament left the live states.
 */
async function reconcile(sql: Sql, row: Row, view: ChainView, now: number): Promise<boolean> {
  const id = row.id;
  const windowEnd = (ms(row.start_at) ?? 0) + row.play_hours * 3_600_000;
  if (view.status === 3) {
    const note = view.vetoed ? "vetoed" : row.note === "underfilled" || row.note === "expired" ? row.note : "cancelled";
    await sql`update veil_tournaments set status = 'refund', note = ${note}, updated_at = now() where id = ${id} and status in ('open','running','done')`;
    return true;
  }
  if (view.status === 1 && view.boundRetired) {
    await sql`update veil_tournaments set status = 'refund', note = 'signer-retired', updated_at = now() where id = ${id} and status in ('open','running','done')`;
    return true;
  }
  if (view.status === 1 && !view.boundOurs) {
    // Bound to a key this server does not hold: it can never sign, so the escrow refunds after the window.
    await sql`update veil_tournaments set status = 'refund', note = 'signer-mismatch', updated_at = now() where id = ${id} and status in ('open','running','done')`;
    return true;
  }
  if (view.status === 1 && row.status === "done" && now >= windowEnd) {
    // Nobody posted the signed result inside the play window: the escrow refunds everyone.
    await sql`update veil_tournaments set status = 'refund', note = 'expired', updated_at = now() where id = ${id} and status = 'done'`;
    return true;
  }
  if (view.status === 2 && view.claimableAt > 0) {
    const at = new Date(view.claimableAt * 1000).toISOString();
    if (iso(row.claimable_at) !== at) await sql`update veil_tournaments set claimable_at = ${at}, updated_at = now() where id = ${id}`;
    row.claimable_at = at;
  }
  return false;
}

/* ------------------------------------------------------------------ matches */

export async function seatForMatch(sql: Sql, id: string, wallet: string, now = Date.now()): Promise<{ ok: true; code: string; round: number; slot: number } | { ok: false; error: string }> {
  return locked(sql, id, async () => {
    const row = await rowOf(sql, id);
    if (!row || row.status !== "running") return { ok: false, error: "This tournament is not running." };
    const me = lower(wallet);
    const round1 = json<Array<[Slot, Slot]>>(row.round1, []);
    const rows = await matchRows(sql, id);
    const bracket = resolveBracket(round1, resultsOf(rows));
    const match = bracket.flat().find((m) => m.state === "ready" && (m.a === me || m.b === me));
    if (!match) return { ok: false, error: "You have no match to play right now." };
    const at = new Date(now).toISOString();
    if (match.a === me)
      await sql`insert into veil_tournament_matches (tournament_id, round, slot, ready_at, a_seen) values (${id}, ${match.round}, ${match.slot}, ${at}, ${at})
        on conflict (tournament_id, round, slot) do update set a_seen = coalesce(veil_tournament_matches.a_seen, excluded.a_seen), ready_at = coalesce(veil_tournament_matches.ready_at, excluded.ready_at)`;
    else
      await sql`insert into veil_tournament_matches (tournament_id, round, slot, ready_at, b_seen) values (${id}, ${match.round}, ${match.slot}, ${at}, ${at})
        on conflict (tournament_id, round, slot) do update set b_seen = coalesce(veil_tournament_matches.b_seen, excluded.b_seen), ready_at = coalesce(veil_tournament_matches.ready_at, excluded.ready_at)`;
    return { ok: true, code: tableCode(id, match.round, match.slot), round: match.round, slot: match.slot };
  });
}

export async function noteRoom(sql: Sql, id: string, round: number, slot: number, roomId: string, now = Date.now()): Promise<void> {
  await sql`update veil_tournament_matches set room_id = ${roomId}, live_at = ${new Date(now).toISOString()} where tournament_id = ${id} and round = ${round} and slot = ${slot} and winner is null`;
}

/** A scored live room: if it was a tournament table, the winner advances. Returns the tournament id. */
export async function recordRoomWin(sql: Sql, roomId: string, winner: string): Promise<string | null> {
  const rows = await sql<{ tournament_id: string; round: number; slot: number }>`select tournament_id, round, slot from veil_tournament_matches where room_id = ${roomId} and winner is null`;
  const hit = rows[0];
  if (!hit) return null;
  const row = await rowOf(sql, hit.tournament_id);
  if (!row || row.status !== "running") return null;
  const bracket = resolveBracket(json<Array<[Slot, Slot]>>(row.round1, []), resultsOf(await matchRows(sql, hit.tournament_id)));
  const match = bracket[hit.round]?.[hit.slot];
  const me = lower(winner);
  if (!match || match.state !== "ready" || (match.a !== me && match.b !== me)) return null;
  await sql`update veil_tournament_matches set winner = ${me}, via = 'play', done_at = now() where room_id = ${roomId} and winner is null`;
  return hit.tournament_id;
}

/* ------------------------------------------------------------------ reads */

function summarize(row: Row, joined: number, names: Map<string, string>): TourneySummary {
  const prizes = json<CardPrize[]>(row.card_prizes, []);
  const bonus = json<JoinerBonus[]>(row.joiner_bonus, []);
  return {
    id: row.id,
    name: row.name,
    creator: row.creator,
    creatorName: names.get(row.creator) ?? row.creator.slice(0, 8),
    token: row.token,
    buyIn: row.buy_in,
    guaranteed: row.guaranteed,
    buyInsToPool: row.buyins_to_pool,
    pool: poolOf({ buyIn: BigInt(row.buy_in), guaranteed: BigInt(row.guaranteed), buyInsToPool: row.buyins_to_pool }, joined, row.token === "free" ? 0 : platformFeeBps).toString(),
    size: row.size,
    sizeMode: row.size_mode,
    minPlayers: row.min_players,
    joined,
    split: json<number[]>(row.split, [10_000]),
    cardPrizes: prizes.map((p) => ({ ...p, name: CARD_MAP.get(p.card)?.name ?? p.card })),
    joinerBonus: bonus.map((b) => ({ ...b, name: CARD_MAP.get(b.card)?.name ?? b.card })),
    startAt: iso(row.start_at) ?? "",
    playHours: row.play_hours,
    status: row.status,
    note: row.note,
    chainTid: row.chain_tid,
    escrow: row.escrow,
    chainId: row.chain_id,
    claimableAt: iso(row.claimable_at),
  };
}

async function profileNames(sql: Sql, wallets: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!wallets.length) return out;
  const rows = await sql.query<{ address: string; name: string }>("select address, name from veil_profiles where lower(address) = any($1)", [wallets.map(lower)]);
  for (const r of rows) out.set(lower(r.address), r.name);
  return out;
}

export { profileNames };

export async function listTournaments(sql: Sql, opts: { wallet?: string | null; limit?: number } = {}): Promise<TourneySummary[]> {
  const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200);
  const rows = opts.wallet
    ? await sql<Row>`select t.* from veil_tournaments t where t.status <> 'pending' and (t.creator = ${lower(opts.wallet)} or exists (select 1 from veil_tournament_players p where p.tournament_id = t.id and p.wallet = ${lower(opts.wallet)}))
        order by t.start_at desc limit ${limit}`
    : await sql<Row>`select * from veil_tournaments where status in ('open','running') or (status in ('done','refund') and updated_at > now() - interval '3 days')
        order by case status when 'open' then 0 when 'running' then 1 else 2 end, start_at limit ${limit}`;
  if (!rows.length) return [];
  const counts = await sql.query<{ tournament_id: string; n: number }>(
    "select tournament_id, count(*)::int as n from veil_tournament_players where tournament_id = any($1) group by tournament_id",
    [rows.map((r) => r.id)],
  );
  const joined = new Map(counts.map((c) => [c.tournament_id, c.n]));
  const names = await profileNames(sql, rows.map((r) => r.creator));
  return rows.map((row) => summarize(row, joined.get(row.id) ?? 0, names));
}

export async function tournamentDetail(sql: Sql, id: string, viewer: string | null): Promise<TourneyDetail | null> {
  const row = await rowOf(sql, id);
  if (!row) return null;
  const players = await playersOf(sql, id);
  const names = await profileNames(sql, [row.creator, ...players.map((p) => p.wallet)]);
  const nameOf = (wallet: string) => players.find((p) => p.wallet === wallet)?.name || names.get(wallet) || wallet.slice(0, 8);
  const summary = summarize(row, players.length, names);
  const me = viewer ? lower(viewer) : null;
  let bracket: BracketView | null = null;
  let myMatch: NonNullable<TourneyDetail["you"]>["match"] = null;
  let out = false;
  if (row.round1) {
    const rows = await matchRows(sql, id);
    const byKey = new Map(rows.map((m) => [matchKey(m.round, m.slot), m]));
    const resolved = resolveBracket(json<Array<[Slot, Slot]>>(row.round1, []), resultsOf(rows));
    const side = (slot: Slot | undefined) => (slot === undefined ? undefined : slot === null ? null : { wallet: slot, name: nameOf(slot) });
    bracket = resolved.map((r) =>
      r.map((m) => {
        const stored = byKey.get(matchKey(m.round, m.slot));
        return {
          round: m.round,
          slot: m.slot,
          a: side(m.a),
          b: side(m.b),
          state: m.state,
          winner: m.winner,
          via: m.via,
          live: Boolean(stored?.room_id) && m.state === "ready",
          readyAt: iso(stored?.ready_at),
        };
      }),
    );
    if (me) {
      const mine = resolved.flat().find((m) => m.state === "ready" && (m.a === me || m.b === me));
      if (mine) {
        const stored = byKey.get(matchKey(mine.round, mine.slot));
        const rival = (mine.a === me ? mine.b : mine.a) as string;
        const readyAt = ms(stored?.ready_at);
        myMatch = {
          round: mine.round,
          slot: mine.slot,
          rival: { wallet: rival, name: nameOf(rival) },
          readyAt: iso(stored?.ready_at),
          live: Boolean(stored?.room_id),
          deadline: readyAt ? new Date(readyAt + row.no_show_minutes * 60_000).toISOString() : null,
        };
      }
      out = resolved.flat().some((m) => m.state === "done" && m.via !== "bye" && (m.a === me || m.b === me) && m.winner !== me);
    }
  }
  const winners = row.winners ? json<string[]>(row.winners, []) : null;
  const joined = me ? players.some((p) => p.wallet === me) : false;
  return {
    ...summary,
    players: players.map((p) => ({ wallet: p.wallet, name: nameOf(p.wallet) })),
    bracket,
    winners,
    resultSig: row.result_sig,
    you: me
      ? { joined, creator: row.creator === me, match: myMatch, place: winners ? (winners.indexOf(me) >= 0 ? winners.indexOf(me) : null) : null, out }
      : null,
    chainArgs: row.status === "pending" && me === row.creator ? chainArgsOf(row) : null,
  };
}

/** Ids worth ticking on a list read. */
export async function activeIds(sql: Sql): Promise<string[]> {
  // Paid results stay watched until claims open: inside the review window the owner may still veto.
  const rows = await sql<{ id: string }>`select id from veil_tournaments where status in ('pending','open','running')
    or (status = 'done' and token <> 'free' and (result_sig is null or claimable_at is null or claimable_at > now()))`;
  return rows.map((r) => r.id);
}

export async function rawStatus(sql: Sql, id: string): Promise<{ status: TourneyStatus; token: TourneyToken; chainTid: string | null; creator: string; startAt: number } | null> {
  const row = await rowOf(sql, id);
  return row ? { status: row.status, token: row.token, chainTid: row.chain_tid, creator: row.creator, startAt: ms(row.start_at) ?? 0 } : null;
}
