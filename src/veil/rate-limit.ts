/**
 * Small in-memory fixed-window rate limiter for public API routes (per process).
 * Keys are "<bucket>:<ip or wallet>". Behind several processes each enforces its own window,
 * which still bounds the load per process; put a proxy limit in front for a global cap.
 */
import { isIP } from "node:net";

export type Limit = { max: number; windowMs: number };

const MAX_KEYS = 50_000;

export class RateLimiter {
  private hits = new Map<string, { start: number; n: number }>();
  private lastSweep = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** True when the call is allowed (and counted). */
  take(key: string, limit: Limit): boolean {
    const t = this.now();
    if (t - this.lastSweep > 60_000) this.sweep(t);
    const slot = this.hits.get(key);
    if (!slot || t - slot.start >= limit.windowMs) {
      this.hits.set(key, { start: t, n: 1 });
      return true;
    }
    if (slot.n >= limit.max) return false;
    slot.n += 1;
    return true;
  }

  /** Seconds until the key's window resets (for Retry-After). */
  retryAfter(key: string, limit: Limit): number {
    const slot = this.hits.get(key);
    return slot ? Math.max(1, Math.ceil((slot.start + limit.windowMs - this.now()) / 1000)) : 1;
  }

  /** Number of tracked keys (tests). */
  get size(): number {
    return this.hits.size;
  }

  private sweep(t: number) {
    this.lastSweep = t;
    for (const [key, slot] of this.hits) if (t - slot.start > 10 * 60_000) this.hits.delete(key);
    // Memory bound under a flood of keys: drop the oldest entries only (never reset everyone's counters).
    if (this.hits.size > MAX_KEYS) {
      let drop = this.hits.size - MAX_KEYS * 0.8;
      for (const key of this.hits.keys()) {
        if (drop-- <= 0) break;
        this.hits.delete(key);
      }
    }
  }
}

const LOOPBACK = ["127.0.0.1", "::1"];

/** "::ffff:1.2.3.4" -> "1.2.3.4"; lower-case; empty for junk. */
export function normalizeIp(raw: string | null | undefined): string {
  let ip = (raw ?? "").trim().toLowerCase();
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  return isIP(ip) ? ip : "";
}

/** IPv6 clients are bucketed by their /64 so rotating addresses inside one network does not dodge a limit. */
function bucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a;
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}

/**
 * The rate-limit identity of a request (R2-L2). Client-supplied headers are NOT trusted by default: the key is the
 * socket peer. A proxy header is honoured only when BOTH are configured and the socket peer is that proxy:
 *   TRUSTED_PROXY_HEADER  the one header our proxy overwrites, e.g. "x-real-ip" (Caddy/nginx) or "cf-connecting-ip"
 *   TRUSTED_PROXY_IPS     comma list of proxy addresses allowed to set it (default: loopback, i.e. a proxy on the same host)
 * For "x-forwarded-for" the LAST hop is used (the one appended by our own proxy), never the first (client-writable).
 * Unusable header values fall back to the socket peer; with no socket address everyone shares "unknown".
 */
export function resolveClientIp(headers: Headers, socketIp: string | null | undefined, env: Record<string, string | undefined> = process.env): string {
  const peer = normalizeIp(socketIp);
  const name = (env.TRUSTED_PROXY_HEADER ?? "").trim().toLowerCase();
  if (name && peer) {
    const trusted = (env.TRUSTED_PROXY_IPS ?? LOOPBACK.join(",")).split(",").map(normalizeIp).filter(Boolean);
    if (trusted.includes(peer)) {
      const value = headers.get(name);
      const parts = value ? value.split(",") : [];
      const candidate = normalizeIp(name === "x-forwarded-for" ? parts[parts.length - 1] : parts[0]);
      if (candidate) return bucket(candidate);
    }
  }
  return peer ? bucket(peer) : "unknown";
}

export function tooMany(seconds: number): Response {
  return Response.json({ error: "Too many requests. Slow down and try again in a moment." }, { status: 429, headers: { "retry-after": String(seconds) } });
}
