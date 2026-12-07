import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { TOURNEY_ABI } from "./tournament-abi.ts";
import { backoffMs, compareFinalized, deliverPending, scanEscrow } from "./tournament-monitor.ts";
import { memoryDb } from "./test-db.ts";
import type { Sql } from "@/lib/db";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const ESCROW = "0x00000000000000000000000000000000000e5c40" as const;

function finalizedLog(id: bigint, winners: string[], block: bigint, tx: string) {
  const topics = encodeEventTopics({ abi: TOURNEY_ABI, eventName: "Finalized", args: { id } });
  const data = encodeAbiParameters([{ type: "address[]" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [winners as `0x${string}`[], 1n, 0n, 0n]);
  return { address: ESCROW, topics, data, blockNumber: block, transactionHash: tx };
}

describe("Finalized-event monitor", () => {
  let sql: Sql;
  let close: () => Promise<void>;
  before(async () => {
    ({ sql, close } = await memoryDb());
  });
  after(async () => close());

  it("compares on-chain winners with the server record", () => {
    const ev = { chainTid: 1n, winners: [A, B], block: 1n, tx: "0x1" };
    assert.equal(compareFinalized(ev, { id: "tn1", status: "done", winners: [A.toUpperCase().replace("0X", "0x"), B], resultSig: "0xs" }), null);
    assert.equal(compareFinalized(ev, { id: "tn1", status: "done", winners: [B, A], resultSig: "0xs" })?.kind, "mismatch");
    assert.equal(compareFinalized(ev, { id: "tn1", status: "running", winners: null, resultSig: null })?.kind, "mismatch");
    assert.equal(compareFinalized(ev, null)?.kind, "unknown");
  });

  it("scans logs, alerts once per finding, posts the webhook and advances its cursor", async () => {
    await sql`insert into veil_tournaments (id, name, creator, size, start_at, status, chain_id, escrow, chain_tid, winners, result_sig)
      values ('tnaaaaaaaaaaaa', 'Good', ${A}, 4, now(), 'done', 31337, ${ESCROW}, '1', ${JSON.stringify([A])}, '0xsig'),
             ('tnbbbbbbbbbbbb', 'Bad', ${A}, 4, now(), 'done', 31337, ${ESCROW}, '2', ${JSON.stringify([A])}, '0xsig')`;
    const logs = [finalizedLog(1n, [A], 10n, "0x01"), finalizedLog(2n, [B], 11n, "0x02"), finalizedLog(3n, [B], 12n, "0x03")];
    const client = { getBlockNumber: async () => 20n, getLogs: async () => logs } as never;
    const posted: string[] = [];
    const fetcher = (async (_url: string, init: { body: string }) => {
      posted.push(JSON.parse(init.body).text);
      return new Response("ok");
    }) as never;
    const env = { TOURNEY_FROM_BLOCK: "1", TOURNEY_ALERT_WEBHOOK: "https://hooks.example/alert" };
    const orig = console.error;
    console.error = () => undefined;
    try {
      const first = await scanEscrow({ sql, client, escrow: ESCROW, chainId: 31337, env, fetcher, confirmations: 0n });
      assert.equal(first.finalized, 3);
      assert.equal(first.alerts, 2, "tid 2 mismatch + tid 3 unknown; tid 1 matches");
      assert.equal(posted.length, 2);
      assert.match(posted.join("\n"), /vetoResult/);
      const again = await scanEscrow({ sql, client: { getBlockNumber: async () => 20n, getLogs: async () => logs } as never, escrow: ESCROW, chainId: 31337, env, fetcher, confirmations: 0n });
      assert.equal(again.alerts, 0, "cursor past the head: nothing rescanned");
      const kinds = await sql<{ kind: string; chain_tid: string }>`select kind, chain_tid from veil_tournament_alerts order by chain_tid`;
      assert.deepEqual(kinds.map((k) => `${k.chain_tid}:${k.kind}`), ["2:mismatch", "3:unknown"]);
    } finally {
      console.error = orig;
    }
  });

  it("retries a failed webhook with exponential backoff until it is delivered (R2-L3)", async () => {
    await sql`delete from veil_tournament_alerts`;
    await sql`insert into veil_tournament_alerts (escrow, chain_tid, kind, detail, tx) values (${ESCROW}, '9', 'mismatch', 'x', '0x09')`;
    const env = { TOURNEY_ALERT_WEBHOOK: "https://hooks.example/alert" };
    let status = 500;
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return new Response("", { status });
    }) as never;
    const orig = console.error;
    console.error = () => undefined;
    try {
      const t0 = Date.now();
      assert.equal(await deliverPending(sql, env, fetcher, t0), 0, "HTTP 500 is a failure, not a delivery");
      assert.equal(calls, 1);
      assert.equal(await deliverPending(sql, env, fetcher, t0 + 10_000), 0);
      assert.equal(calls, 1, "inside the 30 s backoff: not retried");
      assert.equal(await deliverPending(sql, env, fetcher, t0 + 31_000), 0);
      assert.equal(calls, 2);
      assert.equal(await deliverPending(sql, env, fetcher, t0 + 31_000 + 59_000), 0);
      assert.equal(calls, 2, "second backoff is 60 s");
      status = 200;
      assert.equal(await deliverPending(sql, env, fetcher, t0 + 31_000 + 61_000), 1);
      assert.equal(calls, 3);
      assert.equal(await deliverPending(sql, env, fetcher, t0 + 3_600_000), 0);
      assert.equal(calls, 3, "delivered alerts are never re-sent");
      const [row] = await sql<{ notified_at: string | null; webhook_attempts: number }>`select notified_at, webhook_attempts from veil_tournament_alerts`;
      assert.ok(row?.notified_at);
      assert.equal(row?.webhook_attempts, 2);
    } finally {
      console.error = orig;
    }
    assert.deepEqual([1, 2, 3, 4, 8, 20].map(backoffMs), [30_000, 60_000, 120_000, 240_000, 3_600_000, 3_600_000]);
  });

  it("a network error also schedules a retry; no webhook configured means nothing is sent", async () => {
    await sql`delete from veil_tournament_alerts`;
    await sql`insert into veil_tournament_alerts (escrow, chain_tid, kind, detail, tx) values (${ESCROW}, '10', 'vetoed', 'x', '0x0a')`;
    let calls = 0;
    const down = (async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    }) as never;
    const orig = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await deliverPending(sql, { TOURNEY_ALERT_WEBHOOK: "https://hooks.example/a" }, down), 0);
      assert.equal(await deliverPending(sql, {}, down), 0);
      assert.equal(await deliverPending(sql, { TOURNEY_ALERT_WEBHOOK: "http://insecure.example/a" }, down), 0);
    } finally {
      console.error = orig;
    }
    assert.equal(calls, 1);
    const [row] = await sql<{ last_error: string; webhook_attempts: number }>`select last_error, webhook_attempts from veil_tournament_alerts`;
    assert.match(row!.last_error, /ECONNREFUSED/);
    assert.equal(row!.webhook_attempts, 1);
  });

  it("scans only up to head minus the confirmation lag (reorg safety)", async () => {
    await sql`delete from veil_tournament_alerts`;
    await sql`delete from veil_tournament_monitor`;
    const ranges: Array<[bigint, bigint]> = [];
    const client = { getBlockNumber: async () => 100n, getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([a.fromBlock, a.toBlock]), []) } as never;
    const env = { TOURNEY_FROM_BLOCK: "50" };
    const r = await scanEscrow({ sql, client, escrow: ESCROW, chainId: 31337, env, fetcher: (async () => new Response("")) as never, confirmations: 20n });
    assert.equal(r.to, 80n);
    assert.deepEqual(ranges.at(-1), [50n, 80n]);
    const envLag = { ...env, TOURNEY_MONITOR_CONFIRMATIONS: "30" };
    const r2 = await scanEscrow({ sql, client, escrow: ESCROW, chainId: 31337, env: envLag, fetcher: (async () => new Response("")) as never });
    assert.equal(r2.from, 81n, "cursor stays at 80; the lagged head (70) is behind it, nothing is scanned");
    assert.equal(ranges.length, 1);
    const r3 = await scanEscrow({ sql, client: { getBlockNumber: async () => 120n, getLogs: async () => [] } as never, escrow: ESCROW, chainId: 31337, env: envLag, fetcher: (async () => new Response("")) as never });
    assert.equal(r3.to, 90n, "head 120 minus the configured 30 blocks");
    assert.equal(r3.from, 81n);
  });
});
