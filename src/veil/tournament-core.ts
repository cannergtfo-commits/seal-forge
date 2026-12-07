/**
 * Tournament rules with no I/O: draft validation, bracket sizes, seeding, byes,
 * bracket resolution, no-show forfeits and final placements. tournaments.ts is the
 * database layer and tournament-chain.ts the escrow adapter; everything here is
 * unit-tested directly.
 */
import { CARD_MAP, type CardDef } from "./cards";
import { ASHEN_NFT, BLAZAR_NFT, CARDS_NFT, KAGE_NFT } from "./deployed";

export const BRACKET_SIZES = [4, 8, 16, 32] as const;
export type BracketSize = (typeof BRACKET_SIZES)[number];
export type SizeMode = "fixed" | "random";
export type TourneyToken = "free" | "bzb" | "pol";

export const SPLIT_PRESETS = {
  winner: { label: "Winner takes all", bps: [10_000] },
  top2: { label: "Top 2 · 70 / 30", bps: [7_000, 3_000] },
  top3: { label: "Top 3 · 60 / 30 / 10", bps: [6_000, 3_000, 1_000] },
  top4: { label: "Top 4 · 50 / 25 / 12.5 / 12.5", bps: [5_000, 2_500, 1_250, 1_250] },
} as const;
export type SplitPreset = keyof typeof SPLIT_PRESETS;

export const MAX_OPEN_PER_CREATOR = 3;
export const MAX_CARD_PRIZES = 8;
export const MAX_JOINER_BONUSES = 2;
export const START_MIN_MINUTES = 5;
export const START_MAX_MINUTES = 30 * 24 * 60;
export const PLAY_HOURS_DEFAULT = 48;
export const NO_SHOW_MINUTES = 5;
export const STALE_LIVE_MINUTES = 90;
/** Upper bound on a buy-in or pool (wei). Mirrors the escrow's uint96 cap with a lot of headroom. */
export const MAX_WEI = 10n ** 27n;

export type CardPrize = { card: string; amount: number; place: number };
export type JoinerBonus = { card: string; amountEach: number };

export type Draft = {
  name: string;
  token: TourneyToken;
  buyIn: bigint;
  guaranteed: bigint;
  buyInsToPool: boolean;
  sizeMode: SizeMode;
  size: BracketSize;
  split: number[];
  minPlayers: number;
  cardPrizes: CardPrize[];
  joinerBonus: JoinerBonus[];
  startInMinutes: number;
  playHours: number;
};

export type DraftInput = {
  name?: unknown;
  token?: unknown;
  buyIn?: unknown;
  guaranteed?: unknown;
  buyInsToPool?: unknown;
  size?: unknown;
  split?: unknown;
  cardPrizes?: unknown;
  joinerBonus?: unknown;
  startInMinutes?: unknown;
  playHours?: unknown;
};

export function cleanName(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  return [...text]
    .filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127 && ch !== "<" && ch !== ">")
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/** "1.5" (18 decimals) -> wei. Rejects negatives, exponents and more than 18 decimals. */
export function parseAmount(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw >= 0n ? raw : null;
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (text === "") return 0n;
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  return BigInt(whole!) * 10n ** 18n + BigInt((frac + "0".repeat(18)).slice(0, 18));
}

export function formatAmount(wei: bigint | string, digits = 4): string {
  const value = typeof wei === "string" ? BigInt(wei || "0") : wei;
  const whole = value / 10n ** 18n;
  const frac = (value % 10n ** 18n).toString().padStart(18, "0").slice(0, digits).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** The card's NFT contract, or "" when the card has no on-chain edition. */
export function cardContract(card: CardDef): `0x${string}` | "" {
  if (card.edition === "ashen") return ASHEN_NFT;
  if (card.edition === "kage") return KAGE_NFT;
  if (card.edition === "blazar") return BLAZAR_NFT;
  if (card.edition === "core") return CARDS_NFT;
  return "";
}

export function pickRandomSize(rand: () => number = Math.random): BracketSize {
  return BRACKET_SIZES[Math.min(BRACKET_SIZES.length - 1, Math.floor(rand() * BRACKET_SIZES.length))]!;
}

function int(raw: unknown, fallback: number): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : fallback;
  return Number.isFinite(value) ? Math.trunc(value) : Number.NaN;
}

export function validateDraft(input: DraftInput, rand: () => number = Math.random): { ok: true; draft: Draft } | { ok: false; error: string } {
  const name = cleanName(input.name);
  if (name.length < 3) return { ok: false, error: "Give the tournament a name (3 to 40 characters)." };
  const token = input.token === "bzb" || input.token === "pol" ? input.token : input.token === "free" || input.token === undefined ? "free" : null;
  if (!token) return { ok: false, error: "Pick free, BzB or POL." };

  let sizeMode: SizeMode = "fixed";
  let size: BracketSize;
  if (input.size === "random") {
    sizeMode = "random";
    size = pickRandomSize(rand);
  } else {
    const asked = int(input.size, 8);
    if (!(BRACKET_SIZES as readonly number[]).includes(asked)) return { ok: false, error: "Bracket size must be 4, 8, 16, 32 or random." };
    size = asked as BracketSize;
  }

  const buyIn = token === "free" ? 0n : parseAmount(input.buyIn);
  const guaranteed = token === "free" ? 0n : parseAmount(input.guaranteed);
  if (buyIn === null || guaranteed === null) return { ok: false, error: "Amounts must be plain numbers like 2 or 0.5." };
  if (buyIn > MAX_WEI || guaranteed > MAX_WEI) return { ok: false, error: "That amount is too large." };
  const buyInsToPool = input.buyInsToPool === false ? false : true;

  const presetKey = typeof input.split === "string" && input.split in SPLIT_PRESETS ? (input.split as SplitPreset) : "winner";
  const split = [...SPLIT_PRESETS[presetKey].bps];
  const minPlayers = Math.max(2, split.length);
  if (minPlayers > size) return { ok: false, error: "That payout needs a bigger bracket." };

  const cardPrizes: CardPrize[] = [];
  const rawPrizes = Array.isArray(input.cardPrizes) ? input.cardPrizes : [];
  if (rawPrizes.length > MAX_CARD_PRIZES) return { ok: false, error: `Up to ${MAX_CARD_PRIZES} card prizes.` };
  for (const raw of rawPrizes) {
    const row = raw as { card?: unknown; amount?: unknown; place?: unknown };
    const card = typeof row.card === "string" ? CARD_MAP.get(row.card) : undefined;
    const amount = int(row.amount, 1);
    const place = int(row.place, 0);
    if (!card || !cardContract(card)) return { ok: false, error: "A prize card is not a Seal Forge NFT." };
    if (!(amount >= 1 && amount <= 20)) return { ok: false, error: "Card prizes are 1 to 20 copies." };
    if (!(place >= 0 && place < split.length)) return { ok: false, error: "A card prize is set for a place that does not pay." };
    cardPrizes.push({ card: card.id, amount, place });
  }
  const joinerBonus: JoinerBonus[] = [];
  const rawBonus = Array.isArray(input.joinerBonus) ? input.joinerBonus : [];
  if (rawBonus.length > MAX_JOINER_BONUSES) return { ok: false, error: `Up to ${MAX_JOINER_BONUSES} joiner bonus cards.` };
  for (const raw of rawBonus) {
    const row = raw as { card?: unknown; amountEach?: unknown };
    const card = typeof row.card === "string" ? CARD_MAP.get(row.card) : undefined;
    const amountEach = int(row.amountEach, 1);
    if (!card || !cardContract(card)) return { ok: false, error: "A joiner bonus card is not a Seal Forge NFT." };
    if (!(amountEach >= 1 && amountEach <= 5)) return { ok: false, error: "Joiner bonuses are 1 to 5 copies per player." };
    joinerBonus.push({ card: card.id, amountEach });
  }
  const anyCards = cardPrizes.length > 0 || joinerBonus.length > 0;
  if (anyCards && token === "free") {
    // Cards must sit in the escrow, so a free-entry card tournament still runs on chain (0 buy-in).
    return { ok: false, error: "Card prizes need the escrow: pick POL or BzB (a 0 buy-in is fine)." };
  }
  if (token !== "free" && buyIn === 0n && guaranteed === 0n && !anyCards) {
    return { ok: false, error: "A paid tournament needs a buy-in, a prize pool or card prizes. Pick Free for a just-for-glory bracket." };
  }
  if (token !== "free" && !buyInsToPool && buyIn > 0n && guaranteed < hostPrizeFloor(buyIn, minPlayers)) {
    // Same rule as the escrow (L-2): at the smallest field the host cannot come out ahead.
    return { ok: false, error: `If buy-ins go to you, the prize pool must be at least ${minPlayers} buy-ins (what the smallest field pays in).` };
  }

  const startInMinutes = int(input.startInMinutes, 60);
  if (!(startInMinutes >= START_MIN_MINUTES && startInMinutes <= START_MAX_MINUTES)) return { ok: false, error: "Start between 5 minutes and 30 days from now." };
  const playHours = int(input.playHours, PLAY_HOURS_DEFAULT);
  if (!(playHours >= 1 && playHours <= 14 * 24)) return { ok: false, error: "The play window is 1 hour to 14 days." };

  return {
    ok: true,
    draft: { name, token, buyIn, guaranteed, buyInsToPool: token === "free" ? true : buyInsToPool, sizeMode, size, split, minPlayers, cardPrizes, joinerBonus, startInMinutes, playHours },
  };
}

/**
 * Host-take mode (buy-ins go to the host): the guaranteed prize must be at least buyIn * minPlayers.
 * Mirrors TournamentEscrow._checkConfig, so the server never builds a draft the escrow would reject.
 */
export function hostPrizeFloor(buyIn: bigint, minPlayers: number): bigint {
  return buyIn * BigInt(minPlayers);
}

/** The pool a tournament will pay (wei), given how many joined. Fee is 0 unless the escrow sets one. */
export function poolOf(t: { buyIn: bigint; guaranteed: bigint; buyInsToPool: boolean }, joined: number, feeBps = 0): bigint {
  const buyIns = t.buyIn * BigInt(joined);
  const fee = (buyIns * BigInt(feeBps)) / 10_000n;
  return t.guaranteed + (t.buyInsToPool ? buyIns - fee : 0n);
}

/** Share per place, champion gets rounding dust (same math as the escrow's shareOf). */
export function sharesOf(pool: bigint, split: number[]): bigint[] {
  const out = split.map((bps) => (pool * BigInt(bps)) / 10_000n);
  const rest = out.slice(1).reduce((sum, value) => sum + value, 0n);
  if (out.length) out[0] = pool - rest;
  return out;
}

/* ------------------------------------------------------------------ bracket */

export type Slot = string | null;

/** Standard seed order, e.g. 8 -> [1,8,4,5,2,7,3,6]: top seeds meet late and byes spread out. */
export function seedOrder(size: number): number[] {
  let order = [1, 2];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((seed) => [seed, n + 1 - seed]);
  }
  return order;
}

/** Fisher-Yates with an injected random source. */
export function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Deterministic PRNG (mulberry32) so a stored seed reproduces the draw. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Random seeding: shuffle the entrants, then lay them on the standard seed order.
 * Seats past the entrant count are byes. Returns round-one pairs.
 */
export function drawBracket(players: readonly string[], size: number, rand: () => number): Array<[Slot, Slot]> {
  if (players.length > size) throw new Error("more players than seats");
  const seeded = shuffle(players, rand);
  const order = seedOrder(size);
  const pairs: Array<[Slot, Slot]> = [];
  for (let i = 0; i < size; i += 2) {
    const a = order[i]! <= seeded.length ? seeded[order[i]! - 1]! : null;
    const b = order[i + 1]! <= seeded.length ? seeded[order[i + 1]! - 1]! : null;
    pairs.push([a, b]);
  }
  return pairs;
}

export type Via = "play" | "bye" | "forfeit" | "noshow" | "stale";
export type Result = { winner: string; via: Via };
export type MatchState = "waiting" | "ready" | "done";
export type BracketMatch = {
  round: number;
  slot: number;
  a: Slot | undefined; // undefined = still to be decided by an earlier match
  b: Slot | undefined;
  state: MatchState;
  winner: Slot | undefined; // null = nobody (bye vs bye)
  via: Via | null;
};

export const matchKey = (round: number, slot: number) => `${round}:${slot}`;

export function roundsOf(size: number): number {
  return Math.round(Math.log2(size));
}

/**
 * Full bracket from round-one pairs plus recorded results. Byes resolve here,
 * so they never need storing: one empty side is an automatic win, two empty
 * sides send "nobody" forward.
 */
export function resolveBracket(round1: Array<[Slot, Slot]>, results: ReadonlyMap<string, Result>): BracketMatch[][] {
  const size = round1.length * 2;
  const rounds = roundsOf(size);
  const out: BracketMatch[][] = [];
  for (let r = 0; r < rounds; r += 1) {
    const count = size >> (r + 1);
    const row: BracketMatch[] = [];
    for (let s = 0; s < count; s += 1) {
      let a: Slot | undefined;
      let b: Slot | undefined;
      if (r === 0) [a, b] = round1[s]!;
      else {
        const left = out[r - 1]![s * 2]!;
        const right = out[r - 1]![s * 2 + 1]!;
        a = left.state === "done" ? left.winner : undefined;
        b = right.state === "done" ? right.winner : undefined;
      }
      const match: BracketMatch = { round: r, slot: s, a, b, state: "waiting", winner: undefined, via: null };
      if (a !== undefined && b !== undefined) {
        if (a === null || b === null) {
          match.state = "done";
          match.winner = a ?? b;
          match.via = "bye";
        } else {
          const recorded = results.get(matchKey(r, s));
          if (recorded && (recorded.winner === a || recorded.winner === b)) {
            match.state = "done";
            match.winner = recorded.winner;
            match.via = recorded.via;
          } else match.state = "ready";
        }
      }
      row.push(match);
    }
    out.push(row);
  }
  return out;
}

export function championOf(bracket: BracketMatch[][]): Slot | undefined {
  const final = bracket[bracket.length - 1]?.[0];
  return final && final.state === "done" ? final.winner : undefined;
}

/**
 * Final placements, champion first. Everyone else is ranked by the round they were
 * knocked out in (later is better); ties go to the better original seat.
 */
export function placements(bracket: BracketMatch[][], round1: Array<[Slot, Slot]>): string[] {
  const champion = championOf(bracket);
  if (!champion) return [];
  const seat = new Map<string, number>();
  round1.flat().forEach((player, index) => {
    if (player) seat.set(player, index);
  });
  const out: Array<{ player: string; round: number }> = [];
  for (const row of bracket) {
    for (const match of row) {
      if (match.state !== "done" || match.via === "bye" || !match.a || !match.b) continue;
      const loser = match.winner === match.a ? match.b : match.a;
      out.push({ player: loser, round: match.round });
    }
  }
  out.sort((x, y) => y.round - x.round || (seat.get(x.player) ?? 0) - (seat.get(y.player) ?? 0));
  return [champion, ...out.map((row) => row.player)];
}

export type ReadyInfo = { readyAt: number; aSeen: number | null; bSeen: number | null; liveAt: number | null };

/**
 * A ready match that nobody finished in time. One side checked in -> they win by
 * forfeit. Neither -> the better seat advances ("noshow"). A live table that never
 * reported a result -> better seat advances after STALE_LIVE_MINUTES.
 */
export function timeoutResult(match: BracketMatch, info: ReadyInfo, now: number, round1: Array<[Slot, Slot]>, noShowMinutes = NO_SHOW_MINUTES): Result | null {
  if (match.state !== "ready" || !match.a || !match.b) return null;
  const seatOf = (player: string) => round1.flat().indexOf(player);
  const better = seatOf(match.a) <= seatOf(match.b) ? match.a : match.b;
  if (info.liveAt !== null) {
    return now - info.liveAt >= STALE_LIVE_MINUTES * 60_000 ? { winner: better, via: "stale" } : null;
  }
  if (now - info.readyAt < noShowMinutes * 60_000) return null;
  if (info.aSeen !== null && info.bSeen === null) return { winner: match.a, via: "forfeit" };
  if (info.bSeen !== null && info.aSeen === null) return { winner: match.b, via: "forfeit" };
  if (info.aSeen === null && info.bSeen === null) return { winner: better, via: "noshow" };
  // Both checked in but never sat together: give them another window from the later check-in.
  const last = Math.max(info.aSeen!, info.bSeen!);
  return now - last >= noShowMinutes * 60_000 ? { winner: better, via: "noshow" } : null;
}

/** Lobby code for a tournament table. '#' codes are hidden from the open-table list and from typed codes. */
export function tableCode(tournamentId: string, round: number, slot: number): string {
  return `#${tournamentId.slice(2, 10).toUpperCase()}${round}${String.fromCharCode(65 + (slot % 26))}${Math.floor(slot / 26)}`;
}
