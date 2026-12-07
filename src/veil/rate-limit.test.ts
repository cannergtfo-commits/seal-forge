import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, clientIp } from "./rate-limit.ts";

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

  it("reads the proxy's client address", () => {
    const req = (headers: Record<string, string>) => new Request("http://x/", { headers });
    assert.equal(clientIp(req({ "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "1.1.1.1" })), "9.9.9.9");
    assert.equal(clientIp(req({ "x-forwarded-for": "1.1.1.1, 10.0.0.1" })), "1.1.1.1");
    assert.equal(clientIp(req({})), "direct");
  });
});
