import assert from "node:assert/strict";
import test from "node:test";
import { veilBalances, type CardReader } from "./holds.ts";
import { CARDS } from "./cards.ts";

const wallet = "0x00000000000000000000000000000000000000aa" as const;

test("a rejected RPC read throws instead of reading as zero cards", async () => {
  const reader: CardReader = { multicall: async () => { throw new Error("HTTP 429 rate limited"); } };
  await assert.rejects(() => veilBalances(wallet, reader), /429/);
});

test("allowFailure is off so a failed row can never become owns-0", async () => {
  let seen: unknown = null;
  const reader: CardReader = {
    multicall: async (args) => {
      seen = args.allowFailure;
      return args.contracts.map(() => 0n);
    },
  };
  const balances = await veilBalances(wallet, reader);
  assert.equal(seen, false);
  assert.equal(balances.length, CARDS.length);
  assert.ok(balances.every((n) => n === 0));
});

test("real balances map back onto cards in order", async () => {
  const reader: CardReader = { multicall: async (args) => args.contracts.map((_, i) => BigInt(i === 3 ? 2 : 0)) };
  const balances = await veilBalances(wallet, reader);
  assert.equal(balances[3], 2);
  assert.equal(balances.reduce((a, b) => a + b, 0), 2);
});
