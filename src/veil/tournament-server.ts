/**
 * Glue for the routes: ties the tournament store (tournaments.ts) to the escrow
 * adapter (tournament-chain.ts) and to live tables (queue route).
 */
import { getSql } from "@/lib/db";
import type { RoomResult } from "./integrity-store";
import { chainEntrants, escrowConfig, readBoundState, signResult } from "./tournament-chain";
import { activeIds, noteRoom, profileNames, recordRoomWin, seatForMatch, tick, type TickHooks } from "./tournaments";

export function tickHooks(): TickHooks {
  const cfg = escrowConfig();
  return {
    entrants: cfg ? async (row) => chainEntrants(BigInt(row.chainTid), { known: row.known, fromBlock: row.createBlock ? BigInt(row.createBlock) : null }) : undefined,
    sign: cfg
      ? async (row, winners) => {
          // Defence in depth: never sign unless the escrow still binds this tournament to us.
          const state = await readBoundState(BigInt(row.chainTid), undefined, cfg, true);
          if (!state?.boundOurs || state.boundRetired || state.status !== 1) return null;
          return signResult(BigInt(row.chainTid), winners);
        }
      : undefined,
    chainState: cfg
      ? async (row) => {
          const state = await readBoundState(BigInt(row.chainTid));
          return state
            ? { status: state.status, vetoed: state.vetoed, claimableAt: state.claimableAt, boundOurs: state.boundOurs, boundRetired: state.boundRetired }
            : null;
        }
      : undefined,
    names: async (wallets) => profileNames(await getSql(), wallets),
  };
}

let lastSweep = 0;
let sweeping: Promise<void> | null = null;

/** Advance every active tournament, at most every few seconds (lazy scheduler driven by reads). */
export function sweep(force = false): Promise<void> {
  if (sweeping) return sweeping;
  if (!force && Date.now() - lastSweep < 4_000) return Promise.resolve();
  lastSweep = Date.now();
  sweeping = (async () => {
    const sql = await getSql();
    const hooks = tickHooks();
    for (const id of await activeIds(sql)) {
      await tick(sql, id, hooks).catch((error) => console.error(`[tourney] tick failed for ${id}`, error));
    }
  })().finally(() => {
    sweeping = null;
  });
  return sweeping;
}

export async function tourneySeat(id: string, wallet: string): Promise<{ ok: true; code: string; noteRoom: (roomId: string) => Promise<void> } | { ok: false; error: string }> {
  if (!/^tn[0-9a-f]{12}$/.test(id)) return { ok: false, error: "That tournament is gone." };
  const sql = await getSql();
  await tick(sql, id, tickHooks());
  const seat = await seatForMatch(sql, id, wallet);
  if (!seat.ok) return seat;
  return { ok: true, code: seat.code, noteRoom: (roomId) => noteRoom(sql, id, seat.round, seat.slot, roomId) };
}

export async function noteTourneyScores(scored: RoomResult[]): Promise<void> {
  const wins = scored.filter((result) => result.win && result.address && !result.vsBot);
  if (!wins.length) return;
  const sql = await getSql();
  for (const result of wins) {
    const id = await recordRoomWin(sql, result.roomId, result.address);
    if (id) await tick(sql, id, tickHooks());
  }
}
