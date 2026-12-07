import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { confirmCreate, createTournament, joinTournament, tick } from "./tournaments.ts";
import { memoryDb } from "./test-db.ts";
import type { Sql } from "@/lib/db";

const W = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const MIN = 60_000;

describe("tournament critical sections are DB-safe (L-6)", () => {
  let sql: Sql;
  let close: () => Promise<void>;
  before(async () => {
    ({ sql, close } = await memoryDb());
  });
  after(async () => close());

  it("waits for another process's lease, and takes over an expired one", async () => {
    const made = await createTournament(sql, W(1), { name: "Lease Cup", token: "free", size: 4, startInMinutes: 10 }, { paid: null });
    assert.ok(made.ok);
    if (!made.ok) return;
    // Another server process holds this tournament's lease.
    await sql`insert into veil_tournament_locks (id, holder, expires_at) values (${made.id}, 'other-process', ${new Date(Date.now() + 60_000).toISOString()})`;
    let done = false;
    const join = joinTournament(sql, made.id, W(2), "A").then((r) => {
      done = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(done, false, "blocked while the other process holds the lease");
    await sql`delete from veil_tournament_locks where id = ${made.id}`;
    assert.ok((await join).ok);
    // A crashed holder's lease expires and is taken over.
    await sql`insert into veil_tournament_locks (id, holder, expires_at) values (${made.id}, 'crashed', ${new Date(Date.now() - 1_000).toISOString()})`;
    assert.ok((await joinTournament(sql, made.id, W(3), "B")).ok);
    const left = await sql<{ n: number }>`select count(*)::int as n from veil_tournament_locks where id = ${made.id}`;
    assert.equal(left[0]!.n, 0, "lease released after the critical section");
  });

  it("free brackets never overfill under concurrent joins", async () => {
    const made = await createTournament(sql, W(10), { name: "Rush Cup", token: "free", size: 4, startInMinutes: 10 }, { paid: null });
    assert.ok(made.ok);
    if (!made.ok) return;
    const results = await Promise.all(Array.from({ length: 9 }, (_, i) => joinTournament(sql, made.id, W(100 + i), `P${i}`)));
    assert.equal(results.filter((r) => r.ok).length, 4);
    const n = await sql<{ n: number }>`select count(*)::int as n from veil_tournament_players where tournament_id = ${made.id}`;
    assert.equal(n[0]!.n, 4);
  });

  it("one DB row per (chain, escrow, chain tid): a second link is refused, even by a direct insert", async () => {
    const paid = { escrow: W(0xe5), chainId: 31337 };
    const a = await createTournament(sql, W(20), { name: "Link A", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid });
    const b = await createTournament(sql, W(20), { name: "Link B", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid });
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    assert.ok((await confirmCreate(sql, a.id, W(20), 42n, "0xa1")).ok);
    const again = await confirmCreate(sql, b.id, W(20), 42n, "0xb1");
    assert.equal(again.ok, false);
    await assert.rejects(
      sql`update veil_tournaments set chain_tid = '42', status = 'open' where id = ${b.id}`,
      /unique|duplicate/i,
      "the unique index is the final word",
    );
    // Same tid on another chain is a different tournament.
    const c = await createTournament(sql, W(21), { name: "Link C", token: "pol", buyIn: "1", size: 4, startInMinutes: 10 }, { paid: { ...paid, chainId: 137 } });
    assert.ok(c.ok);
    if (c.ok) assert.ok((await confirmCreate(sql, c.id, W(21), 42n, "0xc1")).ok);
  });

  it("seeding is compare-and-set: a tournament another process already started is not re-seeded", async () => {
    const t0 = Date.now();
    const made = await createTournament(sql, W(30), { name: "Seed Cup", token: "free", size: 4, startInMinutes: 10 }, { paid: null, now: t0 });
    assert.ok(made.ok);
    if (!made.ok) return;
    await joinTournament(sql, made.id, W(31), "A", { now: t0 });
    await joinTournament(sql, made.id, W(32), "B", { now: t0 });
    // Simulate a second process that seeded first with its own pairs.
    await sql`update veil_tournaments set status = 'running', seed = '7', round1 = ${JSON.stringify([[W(31), W(32)], [null, null]])} where id = ${made.id}`;
    await tick(sql, made.id, { now: t0 + 11 * MIN, rand: () => 0.9 });
    const row = await sql<{ seed: string }>`select seed from veil_tournaments where id = ${made.id}`;
    assert.equal(row[0]!.seed, "7");
  });
});
