import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, resolveClientIp } from "./rate-limit.ts";

describe("rate limiter", () => {
  it("allows max calls per window per key, then resets", () => {
    let t = 1_000;
    const rl = new RateLimiter(() => t);
    const lim = { max: 3, windowMs: 60_000 };
    assert.deepEqual([1, 2, 3, 4].map(() => rl.take("get:1.2.3.4", lim)), [true, true, true, false]);
    assert.ok(rl.take("get:5.6.7.8", lim), "keys are independent");
    assert.equal(rl.retryAfter("get:1.2.3.4", lim), 60);
    t += 60_000;
    assert.ok(rl.take("get:1.2.3.4", lim));
  });

  const h = (headers: Record<string, string>) => new Headers(headers);

  it("ignores client-supplied IP headers unless a trusted proxy header is configured (R2-L2)", () => {
    const spoof = h({ "cf-connecting-ip": "9.9.9.9", "x-real-ip": "8.8.8.8", "x-forwarded-for": "1.1.1.1" });
    assert.equal(resolveClientIp(spoof, "203.0.113.7", {}), "203.0.113.7");
    assert.equal(resolveClientIp(spoof, "::ffff:203.0.113.7", {}), "203.0.113.7");
    assert.equal(resolveClientIp(spoof, undefined, {}), "unknown");
    assert.equal(resolveClientIp(h({}), "203.0.113.7", { TRUSTED_PROXY_HEADER: "x-real-ip" }), "203.0.113.7", "configured but absent");
  });

  it("honours the configured header only from the configured proxy", () => {
    const env = { TRUSTED_PROXY_HEADER: "x-real-ip" };
    const req = h({ "x-real-ip": "198.51.100.4", "x-forwarded-for": "6.6.6.6" });
    assert.equal(resolveClientIp(req, "127.0.0.1", env), "198.51.100.4", "Caddy/nginx on the same host");
    assert.equal(resolveClientIp(req, "::1", env), "198.51.100.4");
    assert.equal(resolveClientIp(req, "203.0.113.7", env), "203.0.113.7", "a direct client cannot set it");
    assert.equal(resolveClientIp(req, "10.0.0.5", { ...env, TRUSTED_PROXY_IPS: "10.0.0.5, 10.0.0.6" }), "198.51.100.4", "explicit proxy list");
    assert.equal(resolveClientIp(req, "127.0.0.1", { ...env, TRUSTED_PROXY_IPS: "10.0.0.5" }), "127.0.0.1", "loopback is not special once a list is set");
    assert.equal(resolveClientIp(h({ "x-real-ip": "not-an-ip" }), "127.0.0.1", env), "127.0.0.1", "garbage falls back to the peer");
    assert.equal(resolveClientIp(h({ "cf-connecting-ip": "2.2.2.2" }), "127.0.0.1", { TRUSTED_PROXY_HEADER: "CF-Connecting-IP" }), "2.2.2.2", "header name is case-insensitive");
  });

  it("uses the LAST x-forwarded-for hop (the one our proxy appended)", () => {
    const env = { TRUSTED_PROXY_HEADER: "x-forwarded-for" };
    assert.equal(resolveClientIp(h({ "x-forwarded-for": "6.6.6.6, 1.1.1.1, 198.51.100.4" }), "127.0.0.1", env), "198.51.100.4");
    assert.equal(resolveClientIp(h({ "x-forwarded-for": "6.6.6.6" }), "203.0.113.7", env), "203.0.113.7");
  });

  it("buckets IPv6 clients by /64", () => {
    const a = resolveClientIp(h({}), "2001:db8:1:2:aaaa:bbbb:cccc:dddd", {});
    const b = resolveClientIp(h({}), "2001:db8:1:2::1", {});
    assert.equal(a, b);
    assert.notEqual(a, resolveClientIp(h({}), "2001:db8:1:3::1", {}));
  });

  it("evicts the oldest keys under a flood instead of resetting everyone", () => {
    let t = 0;
    const rl = new RateLimiter(() => t);
    const lim = { max: 1, windowMs: 600_000 };
    assert.ok(rl.take("victim", lim));
    assert.equal(rl.take("victim", lim), false);
    for (let i = 0; i < 50_100; i += 1) rl.take(`k${i}`, lim);
    t += 61_000; // trigger a sweep
    rl.take("trigger", lim);
    assert.ok(rl.size <= 50_001);
    // the newest keys keep their counters
    assert.equal(rl.take("k50099", lim), false);
  });
});
