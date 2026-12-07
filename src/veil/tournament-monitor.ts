/**
 * Finalized-event monitor (review condition C2). Every result the escrow accepts is compared with
 * the server's own record of that tournament. A mismatch (winners differ) or an unknown tournament
 * means a results-signer key was used outside this server: alert the Safe owners so they can
 * `vetoResult(id)` inside the review window (resultDelay, 6 h by default).
 *
 * Also records owner vetoes and signer rotations, so every owner action leaves a trail.
 * Alerts go to the server log ("[tourney-monitor] ALERT …"), the veil_tournament_alerts table and,
 * when set, TOURNEY_ALERT_WEBHOOK (Slack / Discord style JSON POST, https only). Delivery is durable: a failed
 * POST is retried with exponential backoff (30 s, 60 s, … capped at 1 h) until it succeeds, across restarts.
 *
 * Reorg lag: scans stop CONFIRMATIONS blocks behind the head (TOURNEY_MONITOR_CONFIRMATIONS, default 20), so a
 * short reorg cannot show the monitor an event that later disappears, nor leave one behind the cursor.
 * This monitor lives in the server it watches; scripts/tourney-watcher.mjs is the independent check.
 */
import { decodeEventLog, getAddress, type Address, type PublicClient } from "viem";
import type { Sql } from "@/lib/db";
import { TOURNEY_ABI } from "./tournament-abi";

export type FinalizedEvent = { chainTid: bigint; winners: string[]; block: bigint; tx: string };
export type ServerRecord = { id: string; status: string; winners: string[] | null; resultSig: string | null } | null;
export type Finding = { kind: "mismatch" | "unknown"; detail: string } | null;

/** Pure comparison: does the on-chain result match what this server decided and signed? */
export function compareFinalized(event: FinalizedEvent, record: ServerRecord): Finding {
  if (!record) return { kind: "unknown", detail: `tournament ${event.chainTid} finalized on chain but this server has no record of it` };
  const onChain = event.winners.map((w) => w.toLowerCase());
  const ours = (record.winners ?? []).map((w) => w.toLowerCase());
  if (!record.winners || !record.resultSig) {
    return { kind: "mismatch", detail: `${record.id}: finalized on chain (${onChain.join(",")}) but this server never signed a result (status ${record.status})` };
  }
  if (onChain.length !== ours.length || onChain.some((w, i) => w !== ours[i])) {
    return { kind: "mismatch", detail: `${record.id}: on-chain winners ${onChain.join(",")} differ from the server record ${ours.join(",")}` };
  }
  return null;
}

type Alert = { escrow: string; chainTid: string; kind: string; detail: string; block?: bigint; tx?: string };

const MAX_BACKOFF_MS = 60 * 60_000;

/** Backoff after `attempts` failed deliveries: 30 s, 60 s, 120 s … capped at one hour. */
export function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.max(0, attempts - 1));
}

type Pending = { id: number; kind: string; chain_tid: string; escrow: string; detail: string; webhook_attempts: number };

function alertText(a: { kind: string; chain_tid: string; escrow: string; detail: string }): string {
  const urgent = a.kind === "mismatch" || a.kind === "unknown";
  return `${urgent ? "ALERT" : "note"} tournament ${a.chain_tid} on ${a.escrow}: ${a.kind}. ${a.detail}${urgent ? " Review now: the Safe can vetoResult(id) until claims open." : ""}`;
}

/**
 * POST every undelivered alert (created in the last 7 days) whose backoff has elapsed. A non-2xx answer or a network
 * error counts as a failure and schedules the next try. Returns how many alerts were delivered.
 */
export async function deliverPending(sql: Sql, env: Record<string, string | undefined>, fetcher: typeof fetch, now: number = Date.now()): Promise<number> {
  const hook = env.TOURNEY_ALERT_WEBHOOK?.trim();
  if (!hook || !/^https:\/\//i.test(hook)) return 0;
  const due = await sql<Pending>`select id, kind, chain_tid, escrow, detail, webhook_attempts from veil_tournament_alerts
    where notified_at is null and created_at > now() - interval '7 days' and next_attempt_at <= ${new Date(now).toISOString()}
    order by id limit 20`;
  let delivered = 0;
  for (const alert of due) {
    const text = alertText(alert);
    let error = "";
    try {
      const res = await fetcher(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) error = `http ${res.status}`;
    } catch (e) {
      error = String(e).slice(0, 200);
    }
    if (!error) {
      await sql`update veil_tournament_alerts set notified_at = now(), last_error = null where id = ${alert.id}`;
      delivered += 1;
    } else {
      const attempts = alert.webhook_attempts + 1;
      console.error(`[tourney-monitor] webhook failed (attempt ${attempts}, retry in ${Math.round(backoffMs(attempts) / 1000)}s): ${error}`);
      await sql`update veil_tournament_alerts set webhook_attempts = ${attempts}, last_error = ${error}, next_attempt_at = ${new Date(now + backoffMs(attempts)).toISOString()} where id = ${alert.id}`;
    }
  }
  return delivered;
}

async function raise(sql: Sql, alert: Alert): Promise<boolean> {
  const rows = await sql<{ id: number }>`insert into veil_tournament_alerts (escrow, chain_tid, kind, detail, block, tx)
      values (${alert.escrow.toLowerCase()}, ${alert.chainTid}, ${alert.kind}, ${alert.detail}, ${alert.block?.toString() ?? null}, ${alert.tx ?? null})
    on conflict do nothing returning id`;
  if (!rows.length) return false; // already raised
  const urgent = alert.kind === "mismatch" || alert.kind === "unknown";
  (urgent ? console.error : console.warn)(`[tourney-monitor] ${alertText({ kind: alert.kind, chain_tid: alert.chainTid, escrow: alert.escrow, detail: alert.detail })}`);
  return true;
}

/**
 * Scan escrow logs from the stored cursor to the head and raise findings. Idempotent (alerts are unique
 * per tournament, kind and tx), so overlapping scans are harmless.
 */
export async function scanEscrow(opts: {
  sql: Sql;
  client: PublicClient;
  escrow: Address;
  chainId: number;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  maxBlocks?: bigint;
  /** Blocks to stay behind the head (default TOURNEY_MONITOR_CONFIRMATIONS or 20). */
  confirmations?: bigint;
  now?: number;
}): Promise<{ from: bigint; to: bigint; finalized: number; alerts: number }> {
  const { sql, client, escrow, chainId } = opts;
  const env = opts.env ?? process.env;
  const fetcher = opts.fetcher ?? fetch;
  const key = escrow.toLowerCase();
  const latest = await client.getBlockNumber();
  const lag = opts.confirmations ?? (/^\d+$/.test(env.TOURNEY_MONITOR_CONFIRMATIONS ?? "") ? BigInt(env.TOURNEY_MONITOR_CONFIRMATIONS!) : 20n);
  const head = latest > lag ? latest - lag : 0n;
  const cursor = await sql<{ last_block: string }>`select last_block from veil_tournament_monitor where escrow = ${key}`;
  const floor = env.TOURNEY_FROM_BLOCK && /^\d+$/.test(env.TOURNEY_FROM_BLOCK) ? BigInt(env.TOURNEY_FROM_BLOCK) : head > 50_000n ? head - 50_000n : 0n;
  const from = cursor[0] ? BigInt(cursor[0].last_block) + 1n : floor;
  if (from > head) {
    await deliverPending(sql, env, fetcher, opts.now);
    return { from, to: head, finalized: 0, alerts: 0 };
  }
  const cap = opts.maxBlocks ?? 200_000n;
  const to = head - from > cap ? from + cap : head;
  const step = 9_000n;
  let finalized = 0;
  let alerts = 0;
  for (let start = from; start <= to; start += step + 1n) {
    const end = start + step > to ? to : start + step;
    const logs = await client.getLogs({ address: escrow, fromBlock: start, toBlock: end });
    for (const log of logs) {
      let event: { eventName: string; args: Record<string, unknown> };
      try {
        event = decodeEventLog({ abi: TOURNEY_ABI, data: log.data, topics: log.topics }) as never;
      } catch {
        continue;
      }
      const tx = log.transactionHash ?? undefined;
      if (event.eventName === "Finalized") {
        finalized += 1;
        const chainTid = event.args.id as bigint;
        const rows = await sql<{ id: string; status: string; winners: string | null; result_sig: string | null }>`select id, status, winners, result_sig from veil_tournaments
          where chain_id = ${chainId} and escrow = ${key} and chain_tid = ${chainTid.toString()}`;
        const row = rows[0];
        const record: ServerRecord = row ? { id: row.id, status: row.status, winners: row.winners ? (JSON.parse(row.winners) as string[]) : null, resultSig: row.result_sig } : null;
        const finding = compareFinalized({ chainTid, winners: (event.args.winners as string[]).map((w) => getAddress(w)), block: log.blockNumber ?? 0n, tx: tx ?? "" }, record);
        if (finding && (await raise(sql, { escrow: key, chainTid: chainTid.toString(), kind: finding.kind, detail: finding.detail, block: log.blockNumber ?? undefined, tx }))) alerts += 1;
      } else if (event.eventName === "ResultVetoed") {
        const chainTid = (event.args.id as bigint).toString();
        if (await raise(sql, { escrow: key, chainTid, kind: "vetoed", detail: "the owner Safe vetoed this result; every entrant can refund", block: log.blockNumber ?? undefined, tx })) alerts += 1;
      } else if (event.eventName === "ResultsSignerChanged") {
        const detail = `results signer ${String(event.args.previous)} -> ${String(event.args.next)}; tournaments bound to the old key now refund`;
        if (await raise(sql, { escrow: key, chainTid: "-", kind: "signer-rotated", detail, block: log.blockNumber ?? undefined, tx })) alerts += 1;
      }
    }
  }
  await sql`insert into veil_tournament_monitor (escrow, last_block, updated_at) values (${key}, ${to.toString()}, now())
    on conflict (escrow) do update set last_block = excluded.last_block, updated_at = now()`;
  await deliverPending(sql, env, fetcher, opts.now);
  return { from, to, finalized, alerts };
}
