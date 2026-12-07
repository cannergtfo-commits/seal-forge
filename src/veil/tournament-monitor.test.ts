import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { TOURNEY_ABI } from "./tournament-abi.ts";
import { compareFinalized, scanEscrow } from "./tournament-monitor.ts";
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
      const first = await scanEscrow({ sql, client, escrow: ESCROW, chainId: 31337, env, fetcher });
      assert.equal(first.finalized, 3);
      assert.equal(first.alerts, 2, "tid 2 mismatch + tid 3 unknown; tid 1 matches");
      assert.equal(posted.length, 2);
      assert.match(posted.join("\n"), /vetoResult/);
      const again = await scanEscrow({ sql, client: { getBlockNumber: async () => 20n, getLogs: async () => logs } as never, escrow: ESCROW, chainId: 31337, env, fetcher });
      assert.equal(again.alerts, 0, "cursor past the head: nothing rescanned");
      const kinds = await sql<{ kind: string; chain_tid: string }>`select kind, chain_tid from veil_tournament_alerts order by chain_tid`;
      assert.deepEqual(kinds.map((k) => `${k.chain_tid}:${k.kind}`), ["2:mismatch", "3:unknown"]);
    } finally {
      console.error = orig;
    }
  });
});
