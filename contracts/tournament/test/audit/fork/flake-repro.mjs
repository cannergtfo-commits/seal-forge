// Local-only reproduction of the round-2 e2e flake on an anvil Polygon fork (no keys: anvil unlocked dev accounts;
// the results signer config is a fresh random key that never signs). Run with --experimental-strip-types from the
// repo root: RPC=http://127.0.0.1:8547 ESCROW=0x… node --experimental-strip-types --import ./scripts/ts-resolve.mjs <this file>
import { createPublicClient, createWalletClient, http, parseEther, defineChain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TOURNEY_ABI } from "../../../../../src/veil/tournament-abi.ts";
import { chainEntrants, settledBlock } from "../../../../../src/veil/tournament-chain.ts";

const RPC = process.env.RPC ?? "http://127.0.0.1:8547";
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(RPC)) throw new Error("local only");
const ESCROW = process.env.ESCROW;
const chain = defineChain({ id: 137, name: "fork", nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const rpc = (method, params = []) => pub.request({ method, params });
const accts = await rpc("eth_accounts");
const wal = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const send = async (from, req) => {
  const hash = await wal(from).writeContract({ address: ESCROW, abi: TOURNEY_ABI, ...req });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${req.functionName} reverted`);
  return rc;
};
const now = (await pub.getBlock()).timestamp;
const cfgT = { token: "0x0000000000000000000000000000000000000000", buyIn: parseEther("0.01"), guaranteed: 0n, maxPlayers: 4, minPlayers: 2, buyInsToPool: true, startTime: now + 120n, playWindow: 3600n, splitBps: [10000] };
const created = await send(accts[0], { functionName: "createTournament", args: [cfgT, [], []] });
const tid = (await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "nextId" }).catch(() => null)) ?? null;
const ev = created.logs.find((l) => l.address.toLowerCase() === ESCROW.toLowerCase());
const chainTid = BigInt(ev.topics[1]);
for (const a of accts.slice(1, 4)) await send(a, { functionName: "join", args: [chainTid], value: cfgT.buyIn });
await rpc("evm_increaseTime", ["0xc8"]);
await rpc("evm_mine");
const head = await pub.getBlockNumber();
const settled = await settledBlock(pub);
const live = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "getTournament", args: [chainTid] });
console.log(`tid ${chainTid} created at block ${created.blockNumber}; head ${head}; settled (finalized tag) ${settled.number}; joined at head ${live[0].joined}`);
const cfg = { escrow: ESCROW, chainId: 137, signer: privateKeyToAccount(generatePrivateKey()) };
for (const [label, opts] of [["server call (known DB players, createBlock)", { known: accts.slice(1, 4).map((a) => a.toLowerCase()), fromBlock: created.blockNumber }], ["no createBlock, no known", { known: [], fromBlock: null }]]) {
  try {
    const got = await chainEntrants(chainTid, opts, {}, pub, cfg);
    console.log(`${label}: returned ${got.length} entrants${got.length < cfgT.minPlayers ? "  <-- a full tournament would be marked underfilled" : ""}`);
  } catch (e) {
    console.log(`${label}: threw (postpone): ${String(e.message ?? e).slice(0, 110)}`);
  }
}
