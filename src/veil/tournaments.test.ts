import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BRACKET_SIZES,
  drawBracket,
  parseAmount,
  placements,
  pickRandomSize,
  poolOf,
  hostPrizeFloor,
  resolveBracket,
  rng,
  seedOrder,
  sharesOf,
  tableCode,
  timeoutResult,
  validateDraft,
  type Result,
  type Slot,
} from "./tournament-core.ts";
import {
  cancelTournament,
  chainArgsOf,
  chainMatches,
  confirmCreate,
  createTournament,
  joinTournament,
  leaveTournament,
  listTournaments,
  noteRoom,
  recordRoomWin,
  seatForMatch,
  tick,
  tournamentDetail,
} from "./tournaments.ts";
import { memoryDb } from "./test-db.ts";
import type { Sql } from "@/lib/db";

const W = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const MIN = 60_000;

describe("tournament rules", () => {
  it("parses amounts strictly", () => {
    assert.equal(parseAmount("1.5"), 1_500_000_000_000_000_000n);
    assert.equal(parseAmount(""), 0n);
    assert.equal(parseAmount("-1"), null);
    assert.equal(parseAmount("1e3"), null);
    assert.equal(parseAmount("0.0000000000000000001"), null);
  });

  it("validates drafts with sensible defaults", () => {
    const ok = validateDraft({ name: "Friday Cup" });
    assert.ok(ok.ok);
    if (ok.ok) {
      assert.equal(ok.draft.token, "free");
      assert.equal(ok.draft.size, 8);
      assert.deepEqual(ok.draft.split, [10_000]);
      assert.equal(ok.draft.minPlayers, 2);
    }
    assert.equal(validateDraft({ name: "x" }).ok, false);
    assert.equal(validateDraft({ name: "Cup", size: 6 }).ok, false);
    assert.equal(validateDraft({ name: "Cup", token: "pol" }).ok, false, "paid needs something escrowed");
    assert.equal(validateDraft({ name: "Cup", token: "pol", buyIn: "1", buyInsToPool: false }).ok, false, "host take needs a prize");
    // L-2: host-take needs a prize of at least buyIn * minPlayers, same as the escrow.
    assert.equal(validateDraft({ name: "Cup", token: "pol", buyIn: "1", guaranteed: "0.000000000000000001", buyInsToPool: false }).ok, false, "dust prize refused");
    assert.equal(validateDraft({ name: "Cup", token: "pol", buyIn: "1", guaranteed: "1.9", buyInsToPool: false }).ok, false);
    assert.equal(validateDraft({ name: "Cup", token: "pol", buyIn: "1", guaranteed: "2", buyInsToPool: false }).ok, true);
    assert.equal(validateDraft({ name: "Cup", token: "pol", buyIn: "1", guaranteed: "2", buyInsToPool: false, split: "top3" }).ok, false, "top 3 needs 3 buy-ins");
    assert.equal(hostPrizeFloor(10n ** 18n, 3), 3n * 10n ** 18n);
    assert.equal(validateDraft({ name: "Cup", token: "free", cardPrizes: [{ card: "nope" }] }).ok, false);
    assert.equal(validateDraft({ name: "Cup", size: 4, split: "top4" }).ok, true);
    assert.equal(validateDraft({ name: "Cup", startInMinutes: 1 }).ok, false);
    const topFour = validateDraft({ name: "Cup", split: "top4", token: "bzb", buyIn: "2" });
    assert.ok(topFour.ok && topFour.draft.minPlayers === 4);
  });

  it("random size picks from the allowed list", () => {
    const seen = new Set<number>();
    const r = rng(7);
    for (let i = 0; i < 200; i += 1) seen.add(pickRandomSize(r));
    assert.deepEqual([...seen].sort((a, b) => a - b), [...BRACKET_SIZES]);
    const draft = validateDraft({ name: "Chaos Cup", size: "random" }, () => 0.99);
    assert.ok(draft.ok && draft.draft.size === 32 && draft.draft.sizeMode === "random");
  });

  it("seed order pairs top seeds apart", () => {
    assert.deepEqual(seedOrder(4), [1, 4, 2, 3]);
    assert.deepEqual(seedOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
  });

  it("byes never pair two empty seats while at least half the bracket is filled", () => {
    for (let n = 4; n <= 8; n += 1) {
      const players = Array.from({ length: n }, (_, i) => W(i + 1));
      const pairs = drawBracket(players, 8, rng(n));
      assert.equal(pairs.flat().filter(Boolean).length, n);
      assert.ok(pairs.every(([a, b]) => a !== null || b !== null));
    }
  });

  it("resolves byes, bye-vs-bye and recorded results", () => {
    const round1: Array<[Slot, Slot]> = [
      ["a", null],
      [null, null],
      ["c", "d"],
      ["e", null],
    ];
    const results = new Map<string, Result>();
    let b = resolveBracket(round1, results);
    assert.equal(b[0]![0]!.winner, "a");
    assert.equal(b[0]![1]!.winner, null);
    assert.equal(b[0]![2]!.state, "ready");
    assert.equal(b[1]![0]!.winner, "a", "a meets nobody and moves on");
    assert.equal(b[1]![1]!.state, "waiting");
    results.set("0:2", { winner: "d", via: "play" });
    b = resolveBracket(round1, results);
    assert.equal(b[1]![1]!.state, "ready");
    results.set("1:1", { winner: "e", via: "play" });
    results.set("2:0", { winner: "e", via: "play" });
    b = resolveBracket(round1, results);
    assert.equal(b[2]![0]!.winner, "e");
    assert.deepEqual(placements(b, round1), ["e", "a", "d", "c"]);
  });

  it("ignores a recorded winner who is not in the match", () => {
    const round1: Array<[Slot, Slot]> = [
      ["a", "b"],
      ["c", "d"],
    ];
    const b = resolveBracket(round1, new Map([["0:0", { winner: "z", via: "play" as const }]]));
    assert.equal(b[0]![0]!.state, "ready");
  });

  it("no-shows forfeit, double no-shows go to the better seat, stale tables resolve", () => {
    const round1: Array<[Slot, Slot]> = [
      ["a", "b"],
      ["c", "d"],
    ];
    const m = resolveBracket(round1, new Map())[0]![0]!;
    const t0 = 1_000_000;
    assert.equal(timeoutResult(m, { readyAt: t0, aSeen: null, bSeen: null, liveAt: null }, t0 + 4 * MIN, round1), null);
    assert.deepEqual(timeoutResult(m, { readyAt: t0, aSeen: null, bSeen: t0 + MIN, liveAt: null }, t0 + 5 * MIN, round1), { winner: "b", via: "forfeit" });
    assert.deepEqual(timeoutResult(m, { readyAt: t0, aSeen: null, bSeen: null, liveAt: null }, t0 + 5 * MIN, round1), { winner: "a", via: "noshow" });
    assert.equal(timeoutResult(m, { readyAt: t0, aSeen: t0, bSeen: t0, liveAt: t0 + MIN }, t0 + 30 * MIN, round1), null);
    assert.deepEqual(timeoutResult(m, { readyAt: t0, aSeen: t0, bSeen: t0, liveAt: t0 }, t0 + 91 * MIN, round1), { winner: "a", via: "stale" });
  });

  it("pool and shares match the escrow math", () => {
    assert.equal(poolOf({ buyIn: 10n, guaranteed: 5n, buyInsToPool: true }, 3), 35n);
    assert.equal(poolOf({ buyIn: 10n, guaranteed: 5n, buyInsToPool: false }, 3), 5n);
    // 5 bps platform fee mirrors the escrow: only buy-ins, rounded down, guarantee untouched.
    const E = 10n ** 18n;
    assert.equal(poolOf({ buyIn: E, guaranteed: 10n * E, buyInsToPool: true }, 4, 5), 14n * E - 2n * 10n ** 15n);
    assert.equal(poolOf({ buyIn: 999n, guaranteed: 0n, buyInsToPool: true }, 2, 5), 1998n);
    assert.equal(poolOf({ buyIn: 1000n, guaranteed: 0n, buyInsToPool: true }, 2, 5), 1999n);
    assert.equal(poolOf({ buyIn: 0n, guaranteed: 50n * E, buyInsToPool: true }, 3, 5), 50n * E);
    const shares = sharesOf(101n, [5_000, 2_500, 1_250, 1_250]);
    assert.equal(shares.reduce((s, v) => s + v, 0n), 101n);
    assert.deepEqual(shares, [52n, 25n, 12n, 12n]);
  });

  it("tournament table codes are hidden '#' codes", () => {
    const code = tableCode("tnabcdef012345", 1, 3);
    assert.ok(code.startsWith("#"));
    assert.notEqual(code, tableCode("tnabcdef012345", 1, 4));
  });
});

describe("tournament lifecycle (PGLite)", () => {
  let sql: Sql;
  let close: () => Promise<void>;
  before(async () => {
    ({ sql, close } = await memoryDb());
  });
  after(async () => close());

  it("runs a free 8-seat bracket with byes, a forfeit and played matches", async () => {
    const t0 = Date.now();
    const made = await createTournament(sql, W(1), { name: "Free Friday", size: 8, startInMinutes: 10, split: "top2" }, { paid: null, now: t0 });
    assert.ok(made.ok);
    if (!made.ok) return;
    assert.equal(made.chainArgs, null);
    for (let i = 1; i <= 5; i += 1) assert.deepEqual(await joinTournament(sql, made.id, W(i), `P${i}`, { now: t0 }), { ok: true });
    assert.deepEqual(await leaveTournament(sql, made.id, W(5), t0), { ok: true });
    await joinTournament(sql, made.id, W(5), "P5", { now: t0 });
    const listed = await listTournaments(sql);
    assert.equal(listed.find((t) => t.id === made.id)?.joined, 5);

    const start = t0 + 11 * MIN;
    await tick(sql, made.id, { now: start, rand: () => 0.42 });
    let d = (await tournamentDetail(sql, made.id, W(1)))!;
    assert.equal(d.status, "running");
    assert.equal(d.bracket!.length, 3);
    assert.equal(d.bracket![0]!.filter((m) => m.via === "bye").length, 3, "5 players in 8 seats -> 3 byes");
    assert.equal(await joinTournament(sql, made.id, W(9), "Late").then((r) => r.ok), false);

    // Play everything: the "a" side wins by a live room, except one match that is a forfeit.
    let forfeitDone = false;
    let clock = start;
    for (let guard = 0; guard < 10 && d.status === "running"; guard += 1) {
      const ready = d.bracket!.flat().filter((m) => m.state === "ready");
      const forfeit: (typeof ready)[number] | null = forfeitDone ? null : ready[0]!;
      for (const m of ready) {
        if (m === forfeit) continue;
        const a = m.a!.wallet;
        const b = m.b!.wallet;
        assert.ok((await seatForMatch(sql, made.id, a, clock)).ok);
        await seatForMatch(sql, made.id, b, clock);
        await noteRoom(sql, made.id, m.round, m.slot, `room-${m.round}-${m.slot}`, clock);
        assert.equal(await recordRoomWin(sql, `room-${m.round}-${m.slot}`, W(999)), null, "a stranger cannot win a table");
        assert.equal(await recordRoomWin(sql, `room-${m.round}-${m.slot}`, a), made.id);
      }
      if (forfeit) {
        forfeitDone = true;
        assert.ok((await seatForMatch(sql, made.id, forfeit.b!.wallet, clock)).ok);
        await tick(sql, made.id, { now: clock + 6 * MIN });
      }
      clock += 7 * MIN;
      await tick(sql, made.id, { now: clock });
      d = (await tournamentDetail(sql, made.id, W(1)))!;
    }
    assert.equal(d.status, "done");
    assert.equal(d.winners!.length, 2);
    assert.ok(d.bracket!.flat().some((m) => m.via === "forfeit"));
    assert.equal(d.resultSig, null, "free tournaments never sign");
    const mine = await listTournaments(sql, { wallet: W(3) });
    assert.ok(mine.some((t) => t.id === made.id));
  });

  it("cancels an underfilled free tournament and lets the host cancel before start", async () => {
    const t0 = Date.now();
    const a = await createTournament(sql, W(20), { name: "Lonely Cup", size: 4, startInMinutes: 5 }, { paid: null, now: t0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    await joinTournament(sql, a.id, W(20), "Host", { now: t0 });
    await tick(sql, a.id, { now: t0 + 6 * MIN });
    assert.equal((await tournamentDetail(sql, a.id, null))!.status, "cancelled");

    const b = await createTournament(sql, W(20), { name: "Second Cup", size: 4, startInMinutes: 5 }, { paid: null, now: t0 });
    assert.ok(b.ok);
    if (!b.ok) return;
    assert.equal((await cancelTournament(sql, b.id, W(21), { now: t0 })).ok, false);
    assert.equal((await cancelTournament(sql, b.id, W(20), { now: t0 })).ok, true);
  });

  it("limits how many tournaments one host runs", async () => {
    const t0 = Date.now();
    for (let i = 0; i < 3; i += 1) assert.ok((await createTournament(sql, W(30), { name: `Cup ${i}` }, { paid: null, now: t0 })).ok);
    assert.equal((await createTournament(sql, W(30), { name: "Cup 4" }, { paid: null, now: t0 })).ok, false);
  });

  it("paid: needs the escrow, confirms the on-chain terms, seats chain entrants and signs results", async () => {
    const t0 = Date.now();
    assert.equal((await createTournament(sql, W(40), { name: "POL Cup", token: "pol", buyIn: "1" }, { paid: null, now: t0 })).ok, false);
    const paid = { escrow: W(0xe5), chainId: 31337 };
    const made = await createTournament(sql, W(40), { name: "POL Cup", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(made.ok && made.chainArgs);
    if (!made.ok || !made.chainArgs) return;
    const args = made.chainArgs;
    assert.equal(args.config.token, "0x0000000000000000000000000000000000000000");
    assert.equal(args.config.buyIn, "1000000000000000000");
    assert.equal(args.config.startTime % 60, 0);
    // Pending drafts are hidden and cannot be joined.
    assert.ok(!(await listTournaments(sql)).some((t) => t.id === made.id));
    const chain = {
      creator: W(40),
      token: args.config.token,
      buyIn: BigInt(args.config.buyIn),
      guaranteed: 0n,
      maxPlayers: 4,
      minPlayers: 2,
      buyInsToPool: true,
      startTime: BigInt(args.config.startTime),
      playWindow: BigInt(args.config.playWindow),
      status: 1,
      split: [10_000],
      cards: [],
      bonuses: [],
    };
    assert.ok(chainMatches(args, chain, W(40)));
    assert.equal(chainMatches(args, { ...chain, buyIn: 2n }, W(40)), false);
    assert.equal(chainMatches(args, chain, W(41)), false);
    assert.ok((await confirmCreate(sql, made.id, W(40), 7n, "0xabc")).ok);

    assert.equal((await joinTournament(sql, made.id, W(41), "A", { now: t0 })).ok, false, "paid join needs a verified tx");
    assert.ok((await joinTournament(sql, made.id, W(41), "A", { now: t0, chainVerified: true, joinTx: "0x01" })).ok);
    assert.equal((await leaveTournament(sql, made.id, W(41), t0)).ok, false, "paid entries cannot leave off-chain");

    // W(42) paid on chain but the app never recorded it; W(43) is in the DB but not on chain.
    await joinTournament(sql, made.id, W(43), "Ghost", { now: t0, chainVerified: true });
    const signed: string[][] = [];
    const bound = { status: 1, vetoed: false, claimableAt: 0, boundOurs: true, boundRetired: false };
    const hooks = {
      entrants: async () => [W(41), W(42)],
      sign: async (_row: { chainTid: string }, winners: string[]) => {
        signed.push(winners);
        return "0xsig";
      },
      chainState: async () => ({ ...bound }),
      names: async () => new Map([[W(42), "Recovered"]]),
    };
    await tick(sql, made.id, { ...hooks, now: t0 + 11 * MIN, rand: () => 0.1 });
    let d = (await tournamentDetail(sql, made.id, W(41)))!;
    assert.equal(d.status, "running");
    const seated = d.bracket![0]!.flatMap((m) => [m.a, m.b]).filter(Boolean).map((p) => p!.wallet).sort();
    assert.deepEqual(seated, [W(41), W(42)]);
    const final = d.bracket!.flat().find((m) => m.state === "ready")!;
    // Nobody shows: better seat advances after the no-show window, result gets signed once.
    await tick(sql, made.id, { ...hooks, now: t0 + 11 * MIN + 1 });
    await tick(sql, made.id, { ...hooks, now: t0 + 17 * MIN });
    d = (await tournamentDetail(sql, made.id, W(41)))!;
    assert.equal(d.status, "done");
    assert.equal(d.resultSig, "0xsig");
    assert.equal(signed.length, 1);
    assert.equal(d.winners![0], final.a!.wallet);
    // A rotated-away bound signer opens refunds; the server never re-signs with a new key (M-2).
    bound.boundRetired = true;
    await tick(sql, made.id, { ...hooks, sign: async () => "0xnewsig", now: t0 + 18 * MIN });
    d = (await tournamentDetail(sql, made.id, W(41)))!;
    assert.equal(d.status, "refund");
    assert.equal(d.note, "signer-retired");
    assert.equal(d.resultSig, "0xsig", "existing signature is left alone; the escrow refunds");
    assert.equal(signed.length, 1, "no re-sign after rotation");
  });

  it("paid: an owner veto turns a finished tournament into refunds; a foreign bound signer never gets a signature", async () => {
    const t0 = Date.now();
    const paid = { escrow: W(0xe5), chainId: 31337 };
    const made = await createTournament(sql, W(70), { name: "Veto Cup", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(made.ok); if (!made.ok) return;
    await confirmCreate(sql, made.id, W(70), 9n, "0xv");
    await joinTournament(sql, made.id, W(71), "A", { now: t0, chainVerified: true });
    await joinTournament(sql, made.id, W(72), "B", { now: t0, chainVerified: true });
    const signed: string[] = [];
    const state = { status: 1, vetoed: false, claimableAt: 0, boundOurs: true, boundRetired: false };
    const hooks = {
      entrants: async () => [W(71), W(72)],
      sign: async (_r: { chainTid: string }, winners: string[]) => { signed.push(winners[0]!); return "0xsig"; },
      chainState: async () => ({ ...state }),
    };
    await tick(sql, made.id, { ...hooks, now: t0 + 11 * MIN, rand: () => 0.3 });
    await tick(sql, made.id, { ...hooks, now: t0 + 17 * MIN });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "done");
    assert.equal(signed.length, 1);
    // Someone posts the result on chain: the claim time is recorded for the countdown.
    const opens = Math.floor(Date.now() / 1000) + 6 * 3600;
    state.status = 2; state.claimableAt = opens;
    await tick(sql, made.id, { ...hooks, now: t0 + 17 * MIN + 5 });
    assert.equal((await tournamentDetail(sql, made.id, null))!.claimableAt, new Date(opens * 1000).toISOString());
    // Owner vetoes during the review window.
    state.status = 3; state.vetoed = true; state.claimableAt = Math.floor(Date.now() / 1000) + 100;
    await tick(sql, made.id, { ...hooks, now: t0 + 18 * MIN });
    let d = (await tournamentDetail(sql, made.id, null))!;
    assert.equal(d.status, "refund");
    assert.equal(d.note, "vetoed");
    // A second tournament whose bound signer is not ours is refunded without a signature.
    const other = await createTournament(sql, W(80), { name: "Foreign", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(other.ok); if (!other.ok) return;
    await confirmCreate(sql, other.id, W(80), 10n, "0xw");
    await joinTournament(sql, other.id, W(81), "A", { now: t0, chainVerified: true });
    await joinTournament(sql, other.id, W(82), "B", { now: t0, chainVerified: true });
    const foreign = { status: 1, vetoed: false, claimableAt: 0, boundOurs: false, boundRetired: false };
    await tick(sql, other.id, { entrants: async () => [W(81), W(82)], sign: async () => "0xno", chainState: async () => ({ ...foreign }), now: t0 + 11 * MIN, rand: () => 0.1 });
    d = (await tournamentDetail(sql, other.id, null))!;
    assert.equal(d.status, "refund");
    assert.equal(d.note, "signer-mismatch");
    assert.equal(d.resultSig, null);
  });

  it("paid: underfilled at start opens refunds; chain read failures postpone the start", async () => {
    const t0 = Date.now();
    const paid = { escrow: W(0xe5), chainId: 31337 };
    const made = await createTournament(sql, W(50), { name: "BzB Cup", token: "bzb", buyIn: "2", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(made.ok);
    if (!made.ok) return;
    await confirmCreate(sql, made.id, W(50), 8n, "0xdef");
    await tick(sql, made.id, { now: t0 + 11 * MIN, entrants: async () => { throw new Error("rpc down"); } });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "open");
    await tick(sql, made.id, { now: t0 + 12 * MIN, entrants: async () => [W(51)] });
    const d = (await tournamentDetail(sql, made.id, null))!;
    assert.equal(d.status, "refund");
    assert.equal(d.note, "underfilled");
  });

  it("paid: a stale entrant read that misses verified joiners postpones the start, never refunds a full bracket (round-2 flake)", async () => {
    const t0 = Date.now();
    const paid = { escrow: W(0xe5), chainId: 31337 };
    const made = await createTournament(sql, W(90), { name: "Stale Cup", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(made.ok);
    if (!made.ok) return;
    assert.ok((await confirmCreate(sql, made.id, W(90), 909n, "0xf1a")).ok);
    for (const n of [91, 92, 93]) assert.ok((await joinTournament(sql, made.id, W(n), `P${n}`, { now: t0, chainVerified: true, joinTx: `0xj${n}` })).ok);
    // The entrant hook answers from a settled block that predates the joins: [] (the old e2e failure), then a partial set.
    await tick(sql, made.id, { now: t0 + 11 * MIN, entrants: async () => [] });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "open", "an empty read with verified joiners is uncertainty, not underfill");
    await tick(sql, made.id, { now: t0 + 11 * MIN, entrants: async () => [W(91)] });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "open");
    // Still uncertain past the play window: the escrow refunds every entrant itself, the row follows as expired.
    const late = await createTournament(sql, W(94), { name: "Stale Late", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid, now: t0 });
    assert.ok(late.ok);
    if (late.ok) {
      assert.ok((await confirmCreate(sql, late.id, W(94), 910n, "0xf1b")).ok);
      assert.ok((await joinTournament(sql, late.id, W(95), "P95", { now: t0, chainVerified: true, joinTx: "0xj95" })).ok);
      assert.ok((await joinTournament(sql, late.id, W(96), "P96", { now: t0, chainVerified: true, joinTx: "0xj96" })).ok);
      await tick(sql, late.id, { now: t0 + 10 * MIN + 30 * 24 * 3_600_000, entrants: async () => [] });
      const d = (await tournamentDetail(sql, late.id, null))!;
      assert.equal(d.status, "refund");
      assert.equal(d.note, "expired");
    }
    // A settled read that sees every joiner seeds the bracket.
    await tick(sql, made.id, { now: t0 + 12 * MIN, entrants: async () => [W(91), W(92), W(93)], rand: () => 0.3 });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "running");
  });

  it("pending paid drafts expire", async () => {
    const t0 = Date.now();
    const made = await createTournament(sql, W(60), { name: "Never Paid", token: "pol", buyIn: "1" }, { paid: { escrow: W(0xe5), chainId: 137 }, now: t0 });
    assert.ok(made.ok);
    if (!made.ok) return;
    assert.ok(chainArgsOf);
    await tick(sql, made.id, { now: t0 + 31 * MIN });
    assert.equal((await tournamentDetail(sql, made.id, null))!.status, "cancelled");
  });
});
