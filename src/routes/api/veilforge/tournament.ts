import { createFileRoute } from "@tanstack/react-router";
import { isHex } from "viem";
import { getSql } from "@/lib/db";
import { profileByToken } from "@/veil/accounts";
import { ASHEN_NFT, BLAZAR_NFT, BZB, CARDS_NFT, KAGE_NFT } from "@/veil/deployed";
import { requestIp } from "@/veil/client-ip";
import { RateLimiter, tooMany } from "@/veil/rate-limit";
import {
  escrowClient,
  escrowConfig,
  isEntrantOnChain,
  paidConfigSnapshot,
  readChainTournament,
  verifyCreateTx,
  verifyJoinTx,
} from "@/veil/tournament-chain";
import { startScheduler } from "@/veil/tournament-server";
import {
  cancelTournament,
  chainMatches,
  confirmCreate,
  createTournament,
  joinTournament,
  leaveTournament,
  listTournaments,
  rawStatus,
  setPlatformFeeBps,
  TourneyBusy,
  tournamentDetail,
} from "@/veil/tournaments";

const ID = /^tn[0-9a-f]{12}$/;

async function viewer(token: unknown): Promise<{ wallet: string; name: string } | null> {
  if (typeof token !== "string" || !token || token === "device") return null;
  const profile = await profileByToken(token).catch(() => null);
  return profile ? { wallet: profile.address.toLowerCase(), name: profile.name } : null;
}

/** Paid tournaments are offered only when the escrow is configured AND its on-chain signer is ours
 *  (cached 60 s for reads; a create re-reads it so nothing new binds to a signer we no longer hold). */
async function paidLive(force = false): Promise<{ escrow: string; chainId: number; feeBps: number; resultDelay: number } | null> {
  const cfg = escrowConfig();
  if (!cfg) return null;
  const snap = await paidConfigSnapshot(force).catch(() => null);
  if (!snap) return null;
  setPlatformFeeBps(snap.feeBps);
  if (!snap.signerOk) return null;
  return { escrow: cfg.escrow, chainId: cfg.chainId, feeBps: snap.feeBps, resultDelay: snap.resultDelay };
}

// L-5: per-IP limits on reads, per-wallet and per-IP limits on writes (per process).
const limiter = new RateLimiter();
const GET_LIMIT = { max: 120, windowMs: 60_000 };
const POST_IP_LIMIT = { max: 60, windowMs: 60_000 };
const POST_WALLET_LIMIT = { max: 30, windowMs: 60_000 };

async function detailReply(id: string, wallet: string | null, status = 200) {
  const sql = await getSql();
  const detail = await tournamentDetail(sql, id, wallet);
  if (!detail) return Response.json({ error: "That tournament is gone." }, { status: 404 });
  return Response.json({ tournament: detail }, { status });
}

export const Route = createFileRoute("/api/veilforge/tournament")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        startScheduler();
        const ipKey = `get:${await requestIp(request)}`;
        if (!limiter.take(ipKey, GET_LIMIT)) return tooMany(limiter.retryAfter(ipKey, GET_LIMIT));
        const url = new URL(request.url);
        if (url.searchParams.get("config") === "1") {
          const live = await paidLive();
          return Response.json({
            paid: Boolean(live),
            feeBps: live?.feeBps ?? 0,
            resultDelay: live?.resultDelay ?? 0,
            escrow: live?.escrow ?? null,
            chainId: live?.chainId ?? 137,
            bzb: BZB,
            cards: [CARDS_NFT, BLAZAR_NFT, KAGE_NFT, ASHEN_NFT],
          });
        }
        const me = await viewer(url.searchParams.get("token"));
        const id = url.searchParams.get("id") ?? "";
        await paidLive().catch(() => null); // cached: keeps the platform fee current for pool figures
        // Reads never tick or scan the chain (L-5): the scheduler advances tournaments in the background.
        if (id) {
          if (!ID.test(id))
            return Response.json({ error: "That tournament is gone." }, { status: 404 });
          return detailReply(id, me?.wallet ?? null);
        }
        // Public lookup by on-chain id, used by the independent watcher (scripts/tourney-watcher.mjs).
        const byChain = url.searchParams.get("chainTid");
        if (byChain) {
          if (!/^\d{1,20}$/.test(byChain)) return Response.json({ error: "That tournament is gone." }, { status: 404 });
          const escrow = (url.searchParams.get("escrow") ?? "").toLowerCase();
          if (escrow && !/^0x[0-9a-f]{40}$/.test(escrow)) return Response.json({ error: "That tournament is gone." }, { status: 404 });
          const sqlc = await getSql();
          const found = await sqlc<{ id: string }>`select id from veil_tournaments where chain_tid = ${byChain} and (${escrow} = '' or escrow = ${escrow}) order by start_at desc limit 1`;
          if (!found[0]) return Response.json({ error: "That tournament is gone." }, { status: 404 });
          return detailReply(found[0].id, null);
        }
        const sql = await getSql();
        const open = await listTournaments(sql);
        const mine = me ? await listTournaments(sql, { wallet: me.wallet }) : [];
        return Response.json({ open, mine });
      },
      POST: async ({ request }) => {
        startScheduler();
        const ipKey = `post:${await requestIp(request)}`;
        if (!limiter.take(ipKey, POST_IP_LIMIT))
          return tooMany(limiter.retryAfter(ipKey, POST_IP_LIMIT));
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown> & {
          op?: string;
          id?: string;
          token?: string;
          txHash?: string;
        };
        const me = await viewer(body.token);
        if (!me) return Response.json({ error: "Sign in to use tournaments." }, { status: 401 });
        const walletKey = `post:${me.wallet}`;
        if (!limiter.take(walletKey, POST_WALLET_LIMIT))
          return tooMany(limiter.retryAfter(walletKey, POST_WALLET_LIMIT));
        try {
          return await handlePost(request, body, me);
        } catch (error) {
          if (error instanceof TourneyBusy)
            return Response.json({ error: error.message }, { status: 503 });
          throw error;
        }
      },
    },
  },
});

async function handlePost(
  _request: Request,
  body: Record<string, unknown> & { op?: string; id?: string; token?: string; txHash?: string },
  me: { wallet: string; name: string },
): Promise<Response> {
  const sql = await getSql();
  const id = typeof body.id === "string" ? body.id : "";

  if (body.op === "create") {
    // The draft rides in its own object: the top-level `token` is the session token.
    const draft =
      body.draft && typeof body.draft === "object" ? (body.draft as Record<string, unknown>) : null;
    if (!draft) return Response.json({ error: "Missing tournament details." }, { status: 400 });
    const made = await createTournament(sql, me.wallet, draft, { paid: await paidLive(true) });
    if (!made.ok) return Response.json({ error: made.error }, { status: 400 });
    // The host is seated in a free bracket right away; paid hosts join like everyone else.
    const fresh = await rawStatus(sql, made.id);
    if (fresh?.token === "free") await joinTournament(sql, made.id, me.wallet, me.name);
    return detailReply(made.id, me.wallet, 201);
  }

  if (!ID.test(id)) return Response.json({ error: "That tournament is gone." }, { status: 404 });
  const status = await rawStatus(sql, id);
  if (!status) return Response.json({ error: "That tournament is gone." }, { status: 404 });

  if (body.op === "confirm") {
    if (typeof body.txHash !== "string" || !isHex(body.txHash) || body.txHash.length !== 66)
      return Response.json({ error: "Missing transaction." }, { status: 400 });
    const cfg = escrowConfig();
    if (!cfg)
      return Response.json({ error: "Paid tournaments are not live yet." }, { status: 400 });
    const created = await verifyCreateTx(body.txHash, me.wallet);
    if (!created.ok) return Response.json({ error: created.error }, { status: 400 });
    const onChain = await readChainTournament(created.chainTid).catch(() => null);
    const detail = await tournamentDetail(sql, id, me.wallet);
    const args = detail?.chainArgs ?? null;
    if (!onChain || !args || !chainMatches(args, onChain, me.wallet)) {
      return Response.json(
        {
          error:
            "The on-chain tournament does not match this draft. Cancel it on chain to get everything back.",
        },
        { status: 400 },
      );
    }
    const ok = await confirmCreate(
      sql,
      id,
      me.wallet,
      created.chainTid,
      body.txHash,
      created.block,
    );
    if (!ok.ok) return Response.json({ error: ok.error }, { status: 400 });
    return detailReply(id, me.wallet);
  }

  if (body.op === "join") {
    if (status.token === "free") {
      const joined = await joinTournament(sql, id, me.wallet, me.name);
      if (!joined.ok) return Response.json({ error: joined.error }, { status: 400 });
      return detailReply(id, me.wallet);
    }
    if (!status.chainTid || !escrowConfig())
      return Response.json({ error: "Paid tournaments are not live yet." }, { status: 400 });
    const chainTid = BigInt(status.chainTid);
    let verified = false;
    let joinTx: string | null = null;
    if (typeof body.txHash === "string" && isHex(body.txHash) && body.txHash.length === 66) {
      const check = await verifyJoinTx(body.txHash, chainTid, me.wallet);
      if (!check.ok) return Response.json({ error: check.error }, { status: 400 });
      verified = true;
      joinTx = body.txHash;
    } else {
      verified = await isEntrantOnChain(chainTid, me.wallet).catch(() => false);
      if (!verified)
        return Response.json({ error: "Pay the buy-in on chain first." }, { status: 400 });
    }
    const joined = await joinTournament(sql, id, me.wallet, me.name, {
      joinTx,
      chainVerified: verified,
    });
    if (!joined.ok) return Response.json({ error: joined.error }, { status: 400 });
    return detailReply(id, me.wallet);
  }

  if (body.op === "leave") {
    const left = await leaveTournament(sql, id, me.wallet);
    if (!left.ok) return Response.json({ error: left.error }, { status: 400 });
    return detailReply(id, me.wallet);
  }

  if (body.op === "cancel") {
    let chainCancelled = false;
    if (status.token !== "free" && status.chainTid) {
      const onChain = await readChainTournament(BigInt(status.chainTid), escrowClient()).catch(
        () => null,
      );
      chainCancelled = onChain?.status === 3;
    }
    const done = await cancelTournament(sql, id, me.wallet, { chainCancelled });
    if (!done.ok) return Response.json({ error: done.error }, { status: 400 });
    return detailReply(id, me.wallet);
  }

  return Response.json({ error: "Unknown request." }, { status: 400 });
}
