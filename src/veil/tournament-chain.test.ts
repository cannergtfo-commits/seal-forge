import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chainEntrants, settledBlock, SETTLE_DEPTH } from "./tournament-chain.ts";

// A fresh random key per run; this file never signs anything.
const cfg = { escrow: "0x00000000000000000000000000000000000e5c40" as const, chainId: 31337, signer: privateKeyToAccount(generatePrivateKey()) };
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const START = 1_800_000_000n;

type Fake = { finalized?: { number: bigint; timestamp: bigint } | "unsupported"; head: bigint; byNumber?: Record<string, bigint>; joined: number; entrants: string[]; logs: string[]; createdAt?: bigint };

function client(f: Fake) {
  const seen: { reads: Array<bigint | undefined>; logsTo: bigint[] } = { reads: [], logsTo: [] };
  const c = {
    async getBlock(args: { blockTag?: string; blockNumber?: bigint }) {
      if (args.blockTag === "finalized") {
        if (!f.finalized || f.finalized === "unsupported") throw new Error("unsupported block tag");
        return f.finalized;
      }
      return { number: args.blockNumber!, timestamp: f.byNumber?.[String(args.blockNumber)] ?? 0n };
    },
    async getBlockNumber() {
      return f.head;
    },
    async readContract(args: { functionName: string; args: unknown[]; blockNumber?: bigint }) {
      seen.reads.push(args.blockNumber);
      if (args.functionName === "getTournament") {
        if (f.createdAt !== undefined && args.blockNumber !== undefined && args.blockNumber < f.createdAt) {
          // Before the create tx the escrow returns the zero struct (no revert for an unknown id).
          return [
            { creator: "0x0000000000000000000000000000000000000000", token: "0x0000000000000000000000000000000000000000", buyIn: 0n, guaranteed: 0n, pool: 0n, hostTake: 0n, maxPlayers: 0, minPlayers: 0, joined: 0, buyInsToPool: false, hostClaimed: false, status: 0, startTime: 0n, playWindow: 0n },
            [],
            [],
            [],
            [],
          ];
        }
        return [
          { creator: A, token: "0x0000000000000000000000000000000000000000", buyIn: 1n, guaranteed: 0n, pool: 0n, hostTake: 0n, maxPlayers: 8, minPlayers: 2, joined: f.joined, buyInsToPool: true, hostClaimed: false, status: 1, startTime: START, playWindow: 3600n },
          [10_000],
          [],
          [],
          [],
        ];
      }
      if (args.functionName === "isEntrant") return !(f.createdAt !== undefined && args.blockNumber !== undefined && args.blockNumber < f.createdAt) && f.entrants.includes(String(args.args[1]).toLowerCase());
      throw new Error(`unexpected ${args.functionName}`);
    },
    async getLogs(args: { fromBlock: bigint; toBlock: bigint }) {
      seen.logsTo.push(args.toBlock);
      if (f.createdAt !== undefined && args.toBlock < f.createdAt) return [];
      return f.logs.map((player) => ({ args: { player } }));
    },
  };
  return { c: c as never, seen };
}

describe("paid bracket entrants are read from a settled block past startTime", () => {
  it("postpones while the settled block is still before startTime (a late join may still land)", async () => {
    const { c } = client({ finalized: { number: 100n, timestamp: START - 1n }, head: 140n, joined: 1, entrants: [A], logs: [A] });
    await assert.rejects(chainEntrants(1n, { known: [A] }, {}, c, cfg), /not settled/);
  });

  it("finds a last-second join the server never recorded, reading state AT the settled block", async () => {
    const { c, seen } = client({ finalized: { number: 200n, timestamp: START + 4n }, head: 230n, joined: 2, entrants: [A, B], logs: [A, B] });
    const got = await chainEntrants(1n, { known: [A], fromBlock: 10n }, {}, c, cfg);
    assert.deepEqual(got.sort(), [A, B].sort());
    assert.ok(seen.reads.every((n) => n === 200n), "every view is pinned to the settled block");
    assert.equal(seen.logsTo.at(-1), 200n);
  });

  it("refuses an incomplete log scan instead of seeding a bracket without a paid entrant", async () => {
    const { c } = client({ finalized: { number: 200n, timestamp: START + 4n }, head: 230n, joined: 2, entrants: [A, B], logs: [A] });
    await assert.rejects(chainEntrants(1n, { known: [A], fromBlock: 10n }, {}, c, cfg), /found 1 of 2/);
  });

  it("falls back to head minus SETTLE_DEPTH when the RPC lacks the finalized tag", async () => {
    const head = 1_000n;
    const { c } = client({ finalized: "unsupported", head, byNumber: { [String(head - SETTLE_DEPTH)]: START + 10n }, joined: 0, entrants: [], logs: [] });
    assert.deepEqual(await settledBlock(c), { number: head - SETTLE_DEPTH, timestamp: START + 10n });
  });

  // Round-2 e2e flake: anvil serves "finalized" as head - 64. With automine and nothing mined during the 5 minute
  // wait for the start, the settled block still predates the createTournament tx, where getTournament returns the
  // zero struct (startTime 0, joined 0). That used to come back as [] and the scheduler refunded all three full
  // tournaments as "underfilled".
  it("never reads a tournament that does not exist yet at the settled block as 0 entrants (fresh-fork flake)", async () => {
    const head = 1_000n;
    const createdAt = 980n; // created + joined 20 blocks ago
    const fork = { finalized: { number: head - 64n, timestamp: START + 300n }, head, joined: 3, entrants: [A, B, "0x00000000000000000000000000000000000000c3"], logs: [A, B, "0x00000000000000000000000000000000000000c3"], createdAt };
    // Server knows the createBlock: refuse before even reading.
    await assert.rejects(chainEntrants(1n, { known: [A, B], fromBlock: createdAt }, {}, client(fork).c, cfg), /not settled/);
    // No createBlock recorded (and no known players): the zero struct itself is refused, not taken as "0 joined".
    await assert.rejects(chainEntrants(1n, { known: [], fromBlock: null }, {}, client(fork).c, cfg), /not settled/);
    // Once the settled block passes the joins, the full entrant set comes back.
    const later = { ...fork, finalized: { number: 1_050n, timestamp: START + 400n }, head: 1_114n };
    assert.equal((await chainEntrants(1n, { known: [A, B], fromBlock: createdAt }, {}, client(later).c, cfg)).length, 3);
  });
});
