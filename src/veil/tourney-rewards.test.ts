import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tableCode } from "./tournament-core.ts";

// rooms.ts pulls in @/lib/db, whose PGLite bootstrap needs Vite's import.meta.glob. Point it at an
// unused Postgres URL instead (lazy pool, never queried here) so this file runs under plain node --test.
process.env.DATABASE_URL ||= "postgres://tests-do-not-connect@127.0.0.1:1/none";
const { drainScores, hostLobby, joinLobby, leaveSeat, prizeFor, rewardGate, tourneyTable } = await import("./rooms.ts");

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const seat = (id: string, address: string) => ({ id, name: id, faction: "elf" as const, address, eligible: true });

describe("tournament tables never mint VeilRewards win vouchers", () => {
  it("a '#' tournament win scores for XP but never opens a reward gate or voucher", async () => {
    drainScores();
    const code = tableCode("tn0123456789ab", 1, 0);
    assert.equal(tourneyTable(code, seat("ta", A)).status, "lobby");
    const joined = tourneyTable(code, seat("tb", B));
    assert.equal(joined.status, "play");
    leaveSeat("tb"); // B concedes; A wins. Scores land before tickets are cleared.
    const scores = drainScores();
    assert.equal(scores.length, 2, "both seats are still scored for XP");
    assert.ok(scores.some((s) => s.address === A && s.win));
    assert.ok(scores.some((s) => s.address === B && !s.win));
    // Winner's ticket is still at the room, so prizeFor / rewardGate see noPrize without touching the DB.
    assert.equal(rewardGate("ta"), "none");
    assert.equal(await prizeFor("ta"), null);
    leaveSeat("ta");
  });

  it("a normal friend-code table still reaches the reward gate (control)", () => {
    drainScores();
    const host = hostLobby(seat("fa", A));
    assert.ok(host.code && !host.code.startsWith("#"));
    assert.equal(joinLobby(host.code!, seat("fb", B)).status, "play");
    leaveSeat("fb");
    assert.equal(rewardGate("fa"), "ready");
    assert.equal(drainScores().length, 2);
    leaveSeat("fa");
  });
});
