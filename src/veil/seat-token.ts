/**
 * Server-issued queue seat ids (L-4). A seat id used to be a client-made `Math.random` string that
 * acted as a bearer token for a live match. Now the server mints it, and it is bound to the signed-in
 * wallet of the session that asked for it:
 *
 *   id = "s" + nonce (20 hex, 80 bits from the CSPRNG) + tag (18 hex)
 *   tag = HMAC-SHA256(secret, "seat|" + nonce + "|" + wallet-lowercase)[:18 hex]
 *
 * Every queue call recomputes the tag with the CALLER's session wallet ("" for guests). A leaked id is
 * useless without that wallet's session token, and nobody can choose or guess an id. Guests (no session)
 * still get unguessable, server-issued ids, but those remain bearer tokens by design (no XP, no rewards).
 *
 * The secret comes from SEAT_SECRET, else from veil_server_secrets (created once, shared by every
 * process, survives restarts so live seats keep working).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql } from "@/lib/db";

const SEAT = /^s[0-9a-f]{38}$/;

export type SeatTokens = { issue: (wallet: string) => string; check: (id: string, wallet: string) => boolean };

export function seatTokens(secret: Buffer): SeatTokens {
  if (secret.length < 16) throw new Error("seat secret too short");
  const tag = (nonce: string, wallet: string) => createHmac("sha256", secret).update(`seat|${nonce}|${wallet.toLowerCase()}`).digest("hex").slice(0, 18);
  return {
    issue: (wallet) => {
      const nonce = randomBytes(10).toString("hex");
      return `s${nonce}${tag(nonce, wallet)}`;
    },
    check: (id, wallet) => {
      if (typeof id !== "string" || !SEAT.test(id)) return false;
      const want = Buffer.from(tag(id.slice(1, 21), wallet), "utf8");
      const got = Buffer.from(id.slice(21), "utf8");
      return want.length === got.length && timingSafeEqual(want, got);
    },
  };
}

let loaded: Promise<SeatTokens> | null = null;

/** The process-wide seat tokens, keyed by SEAT_SECRET or the shared DB secret. */
export function serverSeatTokens(getSql: () => Promise<Sql>, env: Record<string, string | undefined> = process.env): Promise<SeatTokens> {
  loaded ??= (async () => {
    const fromEnv = env.SEAT_SECRET?.trim();
    if (fromEnv && fromEnv.length >= 32) return seatTokens(Buffer.from(fromEnv, "utf8"));
    const sql = await getSql();
    await sql`insert into veil_server_secrets (name, value) values ('seat-hmac', ${randomBytes(32).toString("hex")}) on conflict (name) do nothing`;
    const rows = await sql<{ value: string }>`select value from veil_server_secrets where name = 'seat-hmac'`;
    if (!rows[0]) throw new Error("seat secret missing");
    return seatTokens(Buffer.from(rows[0].value, "hex"));
  })().catch((error) => {
    loaded = null;
    throw error;
  });
  return loaded;
}
