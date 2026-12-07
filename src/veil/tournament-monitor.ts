/**
 * Finalized-event monitor (review condition C2). Every result the escrow accepts is compared with
 * the server's own record of that tournament. A mismatch (winners differ) or an unknown tournament
 * means a results-signer key was used outside this server: alert the Safe owners so they can
 * `vetoResult(id)` inside the review window (resultDelay, 6 h by default).
 *
 * Also records owner vetoes and signer rotations, so every owner action leaves a trail.
 * Alerts go to the server log ("[tourney-monitor] ALERT …"), the veil_tournament_alerts table and,
 * when set, TOURNEY_ALERT_WEBHOOK (Slack / Discord style JSON POST, https only).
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

async function raise(sql: Sql, alert: Alert, env: Record<string, string | undefined>, fetcher: typeof fetch): Promise<boolean> {
  const rows = await sql<{ id: number }>`insert into veil_tournament_alerts (escrow, chain_tid, kind, detail, block, tx)
      values (${alert.escrow.toLowerCase()}, ${alert.chainTid}, ${alert.kind}, ${alert.detail}, ${alert.block?.toString() ?? null}, ${alert.tx ?? null})
    on conflict do nothing returning id`;
  if (!rows.length) return false; // already raised
  const urgent = alert.kind === "mismatch" || alert.kind === "unknown";
  const text = `${urgent ? "ALERT" : "note"} tournament ${alert.chainTid} on ${alert.escrow}: ${alert.kind}. ${alert.detail}${urgent ? " Review now: the Safe can vetoResult(id) until claims open." : ""}`;
  (urgent ? console.error : console.warn)(`[tourney-monitor] ${text}`);
  const hook = env.TOURNEY_ALERT_WEBHOOK?.trim();
  if (hook && /^https:\/\//i.test(hook)) {
    await fetcher(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }) }).catch((error) =>
      console.error("[tourney-monitor] webhook failed", String(error)),
    );
  }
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
}): Promise<{ from: bigint; to: bigint; finalized: number; alerts: number }> {
  const { sql, client, escrow, chainId } = opts;
  const env = opts.env ?? process.env;
  const fetcher = opts.fetcher ?? fetch;
  const key = escrow.toLowerCase();
  const head = await client.getBlockNumber();
  const cursor = await sql<{ last_block: string }>`select last_block from veil_tournament_monitor where escrow = ${key}`;
  const floor = env.TOURNEY_FROM_BLOCK && /^\d+$/.test(env.TOURNEY_FROM_BLOCK) ? BigInt(env.TOURNEY_FROM_BLOCK) : head > 50_000n ? head - 50_000n : 0n;
  const from = cursor[0] ? BigInt(cursor[0].last_block) + 1n : floor;
  if (from > head) return { from, to: head, finalized: 0, alerts: 0 };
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
        if (finding && (await raise(sql, { escrow: key, chainTid: chainTid.toString(), kind: finding.kind, detail: finding.detail, block: log.blockNumber ?? undefined, tx }, env, fetcher))) alerts += 1;
      } else if (event.eventName === "ResultVetoed") {
        const chainTid = (event.args.id as bigint).toString();
        if (await raise(sql, { escrow: key, chainTid, kind: "vetoed", detail: "the owner Safe vetoed this result; every entrant can refund", block: log.blockNumber ?? undefined, tx }, env, fetcher)) alerts += 1;
      } else if (event.eventName === "ResultsSignerChanged") {
        const detail = `results signer ${String(event.args.previous)} -> ${String(event.args.next)}; tournaments bound to the old key now refund`;
        if (await raise(sql, { escrow: key, chainTid: "-", kind: "signer-rotated", detail, block: log.blockNumber ?? undefined, tx }, env, fetcher)) alerts += 1;
      }
    }
  }
  await sql`insert into veil_tournament_monitor (escrow, last_block, updated_at) values (${key}, ${to.toString()}, now())
    on conflict (escrow) do update set last_block = excluded.last_block, updated_at = now()`;
  return { from, to, finalized, alerts };
}
