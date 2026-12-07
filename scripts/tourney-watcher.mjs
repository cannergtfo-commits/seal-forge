#!/usr/bin/env node
// Independent watcher for the TournamentEscrow (review condition: the in-server monitor is not independent).
// Run it on ANOTHER machine (cron every 1-5 minutes, or `--loop 60`). It needs only Node 20+ and a public RPC:
//   - reads Finalized / ResultVetoed / ResultsSignerChanged events from the escrow (JSON-RPC only, no keys),
//   - compares every Finalized result with the game server's PUBLIC tournament API (winners, signed record),
//   - alerts a webhook (retried with backoff, kept in the state file until delivered) and exits 2 on any ALERT.
// A mismatch means the results-signer key was used outside the server: the Safe must vetoResult(id) before claims open.
//
//   WATCH_RPC=https://polygon-bor-rpc.publicnode.com WATCH_ESCROW=0x... WATCH_API=https://play.blazarforce.net \
//   WATCH_WEBHOOK=https://hooks.slack.com/services/... node scripts/tourney-watcher.mjs [--loop 60] [--dry-run]
//
// Env / flags: WATCH_RPC, WATCH_ESCROW, WATCH_API, WATCH_WEBHOOK (https only), WATCH_STATE (default ./tourney-watcher.state.json),
// WATCH_CONFIRMATIONS (blocks behind head, default 20), WATCH_LOOKBACK (first run, blocks, default 20000),
// WATCH_CHUNK (blocks per getLogs, default 2000), WATCH_FROM_BLOCK (first run start), --loop <seconds>, --dry-run (no webhook),
// --allow-local (permit http://localhost RPC/API, for tests).
// Exit codes: 0 ok, 2 an ALERT was raised, 3 the watcher could not verify (RPC or API unreachable), 1 bad config.
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TOPICS = {
  Finalized: "0xd603d3e43beaae785f3bcf33d623b49e42f80e491d256944348012d819ced78b",
  ResultVetoed: "0xa8dfc8e72bc5ca7a4a91f689d53b0018ad1c031a9b11a249e92f23f69c37cde5",
  ResultsSignerChanged: "0xeec0c23257fc3cf9dc04d94a986389144f9849d8a9ec6cb2fb1f51ac8a53aabe",
};

const hex = (n) => `0x${n.toString(16)}`;
const lower = (a) => String(a).toLowerCase();

/** Decode Finalized(uint256 indexed id, address[] winners, uint256 pool, uint256 hostTake, uint256 fee) without any library. */
export function decodeFinalized(log) {
  const id = BigInt(log.topics[1]);
  const data = log.data.slice(2);
  const word = (i) => data.slice(i * 64, (i + 1) * 64);
  const offset = Number(BigInt(`0x${word(0)}`)) / 32;
  const count = Number(BigInt(`0x${word(offset)}`));
  if (!Number.isSafeInteger(count) || count > 64) throw new Error("bad winners length");
  const winners = [];
  for (let i = 0; i < count; i += 1) winners.push(`0x${word(offset + 1 + i).slice(24)}`);
  return { id: id.toString(), winners };
}

/** Pure comparison against the server's public record. null = consistent. */
export function compareResult(event, record) {
  if (!record) return { kind: "unknown", detail: `tournament ${event.id} was finalized on chain but the game server has no record of it` };
  const onChain = event.winners.map(lower);
  const ours = (record.winners ?? []).map(lower);
  if (!record.winners?.length || !record.resultSig) {
    return { kind: "mismatch", detail: `${record.id ?? event.id}: finalized on chain (${onChain.join(",")}) but the server never signed a result (status ${record.status})` };
  }
  if (onChain.length !== ours.length || onChain.some((w, i) => w !== ours[i])) {
    return { kind: "mismatch", detail: `${record.id ?? event.id}: on-chain winners ${onChain.join(",")} differ from the server record ${ours.join(",")}` };
  }
  return null;
}

async function rpc(url, method, params, fetcher) {
  const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`rpc http ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`rpc ${method}: ${json.error.message ?? "error"}`);
  return json.result;
}

async function getLogsChunked(url, address, from, to, chunk, fetcher) {
  const out = [];
  let size = chunk;
  for (let start = from; start <= to; ) {
    const end = start + size - 1n > to ? to : start + size - 1n;
    try {
      const logs = await rpc(url, "eth_getLogs", [{ address, fromBlock: hex(start), toBlock: hex(end), topics: [[TOPICS.Finalized, TOPICS.ResultVetoed, TOPICS.ResultsSignerChanged]] }], fetcher);
      out.push(...logs);
      start = end + 1n;
      size = chunk;
    } catch (error) {
      if (size > 50n) size /= 2n; // range or result-size limit: halve and retry
      else throw error;
    }
  }
  return out;
}

export function backoffMs(attempts) {
  return Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

/** Send pending alerts (state.pending) whose backoff elapsed; failed ones stay with a later retry time. */
export async function flushAlerts(state, { webhook, fetcher, now, dryRun, log }) {
  let sent = 0;
  for (const alert of state.pending) {
    if (alert.nextAt > now) continue;
    if (!webhook || dryRun) continue;
    let error = "";
    try {
      const res = await fetcher(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: alert.text, content: alert.text }), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) error = `http ${res.status}`;
    } catch (e) {
      error = String(e).slice(0, 160);
    }
    if (!error) {
      alert.done = true;
      sent += 1;
    } else {
      alert.attempts += 1;
      alert.nextAt = now + backoffMs(alert.attempts);
      log(`webhook failed (attempt ${alert.attempts}, retry in ${Math.round(backoffMs(alert.attempts) / 1000)}s): ${error}`);
    }
  }
  state.pending = state.pending.filter((a) => !a.done);
  return sent;
}

function loadState(path) {
  if (!existsSync(path)) return { cursor: null, seen: [], pending: [] };
  const s = JSON.parse(readFileSync(path, "utf8"));
  return { cursor: s.cursor ?? null, seen: s.seen ?? [], pending: s.pending ?? [] };
}
function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...state, seen: state.seen.slice(-500) }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** One pass. Returns { code, alerts, scanned: [from,to] }. Never advances the cursor past something it could not verify. */
export async function runOnce(cfg, deps = {}) {
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? Date.now();
  const log = deps.log ?? ((m) => console.log(`[tourney-watcher] ${m}`));
  const state = loadState(cfg.statePath);
  const alerts = [];
  const raise = (kind, key, text) => {
    const id = `${kind}:${key}`;
    if (state.seen.includes(id)) return;
    state.seen.push(id);
    const line = `${kind === "mismatch" || kind === "unknown" ? "ALERT" : "note"} (independent watcher) ${text}${kind === "mismatch" || kind === "unknown" ? " Review now: the Safe can vetoResult(id) until claims open." : ""}`;
    state.pending.push({ text: line, attempts: 0, nextAt: 0 });
    alerts.push({ kind, text: line });
    (kind === "mismatch" || kind === "unknown" ? console.error : console.warn)(`[tourney-watcher] ${line}`);
  };
  let code = 0;
  try {
    const head = BigInt(await rpc(cfg.rpc, "eth_blockNumber", [], fetcher));
    const to = head > cfg.confirmations ? head - cfg.confirmations : 0n;
    const from = state.cursor !== null ? BigInt(state.cursor) + 1n : cfg.fromBlock ?? (to > cfg.lookback ? to - cfg.lookback : 0n);
    if (from <= to) {
      const logs = await getLogsChunked(cfg.rpc, cfg.escrow, from, to, cfg.chunk, fetcher);
      for (const log_ of logs) {
        const topic = log_.topics[0];
        const tx = log_.transactionHash ?? "";
        if (topic === TOPICS.Finalized) {
          const event = decodeFinalized(log_);
          const res = await fetcher(`${cfg.api}/api/veilforge/tournament?chainTid=${event.id}&escrow=${cfg.escrow}`, { signal: AbortSignal.timeout(15_000) });
          let record = null;
          if (res.status === 404) record = null;
          else if (!res.ok) throw new Error(`game API http ${res.status}`); // cannot verify: keep the cursor, retry next pass
          else record = (await res.json()).tournament ?? null;
          const finding = compareResult(event, record);
          if (finding) raise(finding.kind, `${event.id}:${tx}`, `tournament ${event.id} on ${cfg.escrow}: ${finding.kind}. ${finding.detail}`);
        } else if (topic === TOPICS.ResultVetoed) {
          raise("vetoed", `${BigInt(log_.topics[1])}:${tx}`, `tournament ${BigInt(log_.topics[1])}: the owner Safe vetoed the result; entrants can refund.`);
        } else if (topic === TOPICS.ResultsSignerChanged) {
          raise("signer-rotated", tx, `results signer rotated to 0x${log_.topics[2].slice(26)} (tx ${tx}); unfinalized tournaments bound to the old key refund.`);
        }
      }
      state.cursor = to.toString();
    }
    log(`scanned ${from}..${to} (head ${head}), ${alerts.length} new alert(s)`);
  } catch (error) {
    code = 3;
    const key = `unverifiable:${new Date(now).toISOString().slice(0, 13)}`; // at most one alert an hour
    raise("unverifiable", key, `the watcher could not verify the escrow against the game API: ${String(error).slice(0, 200)}`);
  }
  await flushAlerts(state, { webhook: cfg.webhook, fetcher, now, dryRun: cfg.dryRun, log });
  saveState(cfg.statePath, state);
  if (alerts.some((a) => a.kind === "mismatch" || a.kind === "unknown")) code = 2;
  return { code, alerts, pending: state.pending.length };
}

export function configFrom(env, argv) {
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const allowLocal = argv.includes("--allow-local");
  const rpc = env.WATCH_RPC ?? "";
  const api = (env.WATCH_API ?? "").replace(/\/+$/, "");
  const escrow = lower(env.WATCH_ESCROW ?? "");
  const okUrl = (u) => /^https:\/\//i.test(u) || (allowLocal && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u));
  if (!okUrl(rpc)) throw new Error("WATCH_RPC must be an https URL");
  if (!okUrl(api)) throw new Error("WATCH_API must be an https URL (your game server)");
  if (!/^0x[0-9a-f]{40}$/.test(escrow)) throw new Error("WATCH_ESCROW must be the escrow address");
  const webhook = (env.WATCH_WEBHOOK ?? "").trim();
  if (webhook && !/^https:\/\//i.test(webhook)) throw new Error("WATCH_WEBHOOK must be https");
  const num = (v, d) => (/^\d+$/.test(v ?? "") ? BigInt(v) : d);
  return {
    rpc, api, escrow, webhook,
    statePath: env.WATCH_STATE ?? "./tourney-watcher.state.json",
    confirmations: num(env.WATCH_CONFIRMATIONS, 20n),
    lookback: num(env.WATCH_LOOKBACK, 20000n),
    chunk: num(env.WATCH_CHUNK, 2000n),
    fromBlock: env.WATCH_FROM_BLOCK && /^\d+$/.test(env.WATCH_FROM_BLOCK) ? BigInt(env.WATCH_FROM_BLOCK) : null,
    dryRun: argv.includes("--dry-run"),
    loopSeconds: Number(flag("--loop") ?? 0) || 0,
  };
}

async function main() {
  let cfg;
  try {
    cfg = configFrom(process.env, process.argv.slice(2));
  } catch (error) {
    console.error(`[tourney-watcher] ${error.message}`);
    process.exit(1);
  }
  if (!cfg.loopSeconds) {
    const { code } = await runOnce(cfg);
    process.exit(code);
  }
  for (;;) {
    await runOnce(cfg);
    await new Promise((r) => setTimeout(r, cfg.loopSeconds * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
