import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { seatTokens, serverSeatTokens } from "./seat-token.ts";
import { memoryDb } from "./test-db.ts";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";

describe("server-issued, wallet-bound seat ids (L-4)", () => {
  it("only the session wallet that got a seat can use it", () => {
    const t = seatTokens(randomBytes(32));
    const id = t.issue(A);
    assert.match(id, /^s[0-9a-f]{38}$/);
    assert.ok(id.length <= 40, "fits the queue's id limit");
    assert.ok(t.check(id, A));
    assert.ok(t.check(id, A.toUpperCase().replace("0X", "0x")), "case-insensitive wallet");
    assert.equal(t.check(id, B), false, "another wallet's session cannot drive it");
    assert.equal(t.check(id, ""), false, "no session cannot drive a signed-in seat");
    const guest = t.issue("");
    assert.ok(t.check(guest, ""));
    assert.equal(t.check(guest, A), false);
  });

  it("client-made ids and tampered tags are refused; ids never repeat", () => {
    const t = seatTokens(randomBytes(32));
    assert.equal(t.check("pab12cd34", ""), false, "old Math.random ids");
    const id = t.issue(A);
    const flipped = id.slice(0, -1) + (id.endsWith("0") ? "1" : "0");
    assert.equal(t.check(flipped, A), false);
    assert.equal(seatTokens(randomBytes(32)).check(id, A), false, "another secret");
    const many = new Set(Array.from({ length: 2000 }, () => t.issue(A)));
    assert.equal(many.size, 2000);
  });

  it("the DB secret is created once and shared (restarts keep live seats)", async () => {
    const { sql, close } = await memoryDb();
    try {
      const one = await serverSeatTokens(async () => sql, {});
      const id = one.issue(A);
      const rows = await sql<{ n: number }>`select count(*)::int as n from veil_server_secrets where name = 'seat-hmac'`;
      assert.equal(rows[0]!.n, 1);
      const value = await sql<{ value: string }>`select value from veil_server_secrets where name = 'seat-hmac'`;
      assert.ok(seatTokens(Buffer.from(value[0]!.value, "hex")).check(id, A), "a second process with the same DB accepts it");
    } finally {
      await close();
    }
  });
});
