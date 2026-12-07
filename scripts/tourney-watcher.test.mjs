import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbi, toEventSelector } from "viem";
import { TOPICS, backoffMs, compareResult, configFrom, decodeFinalized, runOnce } from "./tourney-watcher.mjs";

const ESCROW = "0x00000000000000000000000000000000000e5c40";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const abi = parseAbi([
  "event Finalized(uint256 indexed id, address[] winners, uint256 pool, uint256 hostTake, uint256 fee)",
  "event ResultVetoed(uint256 indexed id)",
  "event ResultsSignerChanged(address indexed previous, address indexed next)",
]);
const finalized = (id, winners, tx = "0x01") => ({
  topics: encodeEventTopics({ abi, eventName: "Finalized", args: { id } }),
  data: encodeAbiParameters([{ type: "address[]" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [winners, 1n, 2n, 3n]),
  transactionHash: tx,
});

describe("tourney-watcher", () => {
  it("topic hashes match the event signatures", () => {
    assert.equal(TOPICS.Finalized, toEventSelector(abi[0]));
    assert.equal(TOPICS.ResultVetoed, toEventSelector(abi[1]));
    assert.equal(TOPICS.ResultsSignerChanged, toEventSelector(abi[2]));
  });

  it("decodes Finalized without a library", () => {
    assert.deepEqual(decodeFinalized(finalized(7n, [A, B])), { id: "7", winners: [A, B] });
  });

  it("compares with the server record", () => {
    const ev = { id: "1", winners: [A, B] };
    assert.equal(compareResult(ev, { id: "tn1", status: "done", winners: [A.toUpperCase().replace("0X", "0x"), B], resultSig: "0xs" }), null);
    assert.equal(compareResult(ev, { id: "tn1", status: "done", winners: [B, A], resultSig: "0xs" }).kind, "mismatch");
    assert.equal(compareResult(ev, { id: "tn1", status: "running", winners: null, resultSig: null }).kind, "mismatch");
    assert.equal(compareResult(ev, null).kind, "unknown");
  });

  it("refuses non-https config unless --allow-local, and reads limits", () => {
    const env = { WATCH_RPC: "https://rpc.example", WATCH_API: "https://play.example/", WATCH_ESCROW: ESCROW, WATCH_CONFIRMATIONS: "5" };
    const cfg = configFrom(env, []);
    assert.equal(cfg.api, "https://play.example");
    assert.equal(cfg.confirmations, 5n);
    assert.throws(() => configFrom({ ...env, WATCH_RPC: "http://rpc.example" }, []));
    assert.throws(() => configFrom({ ...env, WATCH_WEBHOOK: "http://hook" }, []));
    assert.throws(() => configFrom({ ...env, WATCH_ESCROW: "0x1" }, []));
    assert.equal(configFrom({ ...env, WATCH_RPC: "http://127.0.0.1:8545", WATCH_API: "http://127.0.0.1:8090" }, ["--allow-local"]).rpc, "http://127.0.0.1:8545");
  });

  it("alerts a webhook on a mismatch, retries until delivered, advances the cursor only when it can verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-"));
    const statePath = join(dir, "state.json");
    const cfg = { rpc: "https://rpc.example", api: "https://play.example", escrow: ESCROW, webhook: "https://hook.example/x", statePath, confirmations: 20n, lookback: 100n, chunk: 2000n, fromBlock: null, dryRun: false };
    let apiStatus = 200;
    let hookStatus = 500;
    const posted = [];
    const logs = [finalized(1n, [A], "0x01"), finalized(2n, [B], "0x02")];
    const fetcher = async (url, init) => {
      if (url === "https://rpc.example") {
        const body = JSON.parse(init.body);
        if (body.method === "eth_blockNumber") return Response.json({ result: "0x3e8" }); // 1000
        if (body.method === "eth_getLogs") return Response.json({ result: logs });
      }
      if (String(url).startsWith("https://play.example/")) {
        if (apiStatus !== 200) return new Response("down", { status: apiStatus });
        const tid = new URL(url).searchParams.get("chainTid");
        const winners = tid === "1" ? [A] : [A]; // server says A for both; chain says B for #2
        return Response.json({ tournament: { id: `tn${tid}`, status: "done", winners, resultSig: "0xs" } });
      }
      if (url === "https://hook.example/x") {
        posted.push(JSON.parse(init.body).text);
        return new Response("", { status: hookStatus });
      }
      throw new Error(`unexpected ${url}`);
    };
    const quiet = { log: () => undefined };
    const orig = [console.error, console.warn];
    console.error = console.warn = () => undefined;
    try {
      // API down: unverifiable, cursor stays unset
      apiStatus = 503;
      let r = await runOnce(cfg, { fetcher, now: 1_000, ...quiet });
      assert.equal(r.code, 3);
      assert.equal(JSON.parse(readFileSync(statePath, "utf8")).cursor, null);
      // API up: #2 is a mismatch; the webhook fails (500) so the alert stays pending
      apiStatus = 200;
      r = await runOnce(cfg, { fetcher, now: 2_000_000, ...quiet });
      assert.equal(r.code, 2);
      assert.equal(r.alerts.filter((a) => a.kind === "mismatch").length, 1);
      assert.match(r.alerts.find((a) => a.kind === "mismatch").text, /tournament 2/);
      assert.ok(r.pending >= 1, "undelivered alert kept");
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(state.cursor, "980");
      // hook recovers: a later pass delivers it once and does not repeat the alert
      hookStatus = 200;
      const before = posted.length;
      r = await runOnce(cfg, { fetcher, now: 2_000_000 + 3_700_000, ...quiet });
      assert.equal(r.alerts.length, 0, "no duplicate alert");
      assert.equal(r.pending, 0);
      assert.ok(posted.length > before);
      assert.ok(posted.some((t) => /independent watcher/.test(t) && /vetoResult/.test(t)));
    } finally {
      [console.error, console.warn] = orig;
    }
    assert.deepEqual([1, 2, 3, 9].map(backoffMs), [30_000, 60_000, 120_000, 3_600_000]);
  });
});
