/**
 * Small in-memory fixed-window rate limiter for public API routes (per process).
 * Keys are "<bucket>:<ip or wallet>". Behind several processes each enforces its own window,
 * which still bounds the load per process; put a proxy limit in front for a global cap.
 */
export type Limit = { max: number; windowMs: number };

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

  private sweep(t: number) {
    this.lastSweep = t;
    for (const [key, slot] of this.hits) if (t - slot.start > 10 * 60_000) this.hits.delete(key);
    if (this.hits.size > 50_000) this.hits.clear(); // memory bound under a flood of spoofed keys
  }
}

/** Client address as seen by our proxy: Cloudflare, then nginx's X-Real-IP, then the first X-Forwarded-For hop. */
export function clientIp(request: Request): string {
  const h = request.headers;
  const raw = h.get("cf-connecting-ip") ?? h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0] ?? "";
  const ip = raw.trim().slice(0, 64);
  return ip || "direct";
}

export function tooMany(seconds: number): Response {
  return Response.json({ error: "Too many requests. Slow down and try again in a moment." }, { status: 429, headers: { "retry-after": String(seconds) } });
}
