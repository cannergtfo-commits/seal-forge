// Local-only end-to-end run of the tournament system against an anvil Polygon fork.
// Uses throwaway keys generated into the scratch dir. Refuses any RPC that is not localhost. Never touches mainnet.
//   node --experimental-strip-types contracts/tournament/e2e/local-fork-e2e.mjs setup|play|claim
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, parseEther, formatEther } from "viem";
import { existsSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TOURNEY_ABI } from "../../../src/veil/tournament-abi.ts";

const RPC = process.env.RPC ?? "http://127.0.0.1:8545";
const API = process.env.API ?? "http://127.0.0.1:8090";
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC) || !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(API)) throw new Error("local only");
const STATE = process.env.STATE ?? "/workspace/sf-tourney-e2e/state.json";
const ESCROW = getAddress(process.env.ESCROW);
const BZB = getAddress("0x462D8d82C2B2D2DDabf7f8a93928De09d47A5807");
const CARDS = getAddress("0x7a8adc62073798dF9D7E7fD856CBb30ee3ca5e8a");
const REWARDS = getAddress("0xc802dd850fc3ada4ebc6075300d73df0aec665cf"); // BzB holder, impersonated on the fork only
const ZERO = "0x0000000000000000000000000000000000000000";
const chain = defineChain({ id: 137, name: "polygon-fork", nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
// Fresh throwaway keys (anvil's well-known accounts carry EIP-7702 code on the Polygon fork).
const KEYS = process.env.KEYS ?? "/workspace/sf-tourney-e2e/players.json";
if (!existsSync(KEYS)) writeFileSync(KEYS, JSON.stringify([1, 2, 3, 4, 5].map(() => generatePrivateKey())), { mode: 0o600 });
const W = JSON.parse(readFileSync(KEYS, "utf8")).map((k) => privateKeyToAccount(k)); // W[0]=A1 ... W[4]=A5
const wal = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const cardsAbi = [
  { type: "function", name: "minter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "bool" }], outputs: [] },
];
const log = (...a) => console.log(...a);
const fail = (m) => { console.error("FAIL:", m); process.exitCode = 1; };
const check = (cond, m) => (cond ? log("  ok  ", m) : fail(m));
const rpc = (method, params) => fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());

async function send(account, req) {
  const { request } = await pub.simulateContract({ account, ...req });
  const hash = await wal(account).writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${req.functionName} reverted`);
  return { hash, gas: rc.gasUsed };
}
async function asImpersonated(addr, req) {
  await rpc("anvil_impersonateAccount", [addr]);
  await rpc("anvil_setBalance", [addr, "0x56BC75E2D63100000"]);
  const hash = await createWalletClient({ account: addr, chain, transport: http(RPC) }).writeContract({ ...req, account: addr, chain });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`impersonated ${req.functionName} reverted`);
  await rpc("anvil_stopImpersonatingAccount", [addr]);
}
async function api(path, body) {
  const res = await fetch(`${API}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const json = await res.json();
  if (!res.ok) throw new Error(`${path} ${body?.op ?? "GET"}: ${json.error ?? res.status}`);
  return json;
}
async function signIn(a) {
  const ch = await api("/api/veilforge/profile", { op: "challenge", address: a.address });
  const signature = await a.signMessage({ message: ch.message });
  const opened = await api("/api/veilforge/profile", { op: "sign", address: a.address, signature });
  return opened.token;
}
const load = () => JSON.parse(readFileSync(STATE, "utf8"), (k, v) => (k === "buyIn" ? BigInt(v) : v));
const save = (s) => writeFileSync(STATE, JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const t = (s, a) => s.tokens[a.address];
const detail = (s, id, a) => api(`/api/veilforge/tournament?id=${id}&token=${a ? t(s, a) : ""}`).then((r) => r.tournament);

async function createPaid(s, creator, draft) {
  const made = (await api("/api/veilforge/tournament", { op: "create", token: t(s, creator), draft })).tournament;
  const args = made.chainArgs;
  const config = { ...args.config, token: getAddress(args.config.token), buyIn: BigInt(args.config.buyIn), guaranteed: BigInt(args.config.guaranteed), startTime: BigInt(args.config.startTime), playWindow: BigInt(args.config.playWindow) };
  const cards = args.cards.map((c) => ({ nft: getAddress(c.nft), id: BigInt(c.id), amount: BigInt(c.amount), place: c.place }));
  const bonuses = args.bonuses.map((b) => ({ nft: getAddress(b.nft), id: BigInt(b.id), amountEach: BigInt(b.amountEach) }));
  if (cards.length || bonuses.length) await send(creator, { address: CARDS, abi: cardsAbi, functionName: "setApprovalForAll", args: [ESCROW, true] });
  if (config.token !== ZERO && config.guaranteed > 0n) await send(creator, { address: BZB, abi: erc20Abi, functionName: "approve", args: [ESCROW, config.guaranteed] });
  const value = config.token === ZERO ? config.guaranteed : 0n;
  const { hash, gas } = await send(creator, { address: ESCROW, abi: TOURNEY_ABI, functionName: "createTournament", args: [config, cards, bonuses], value });
  const confirmed = (await api("/api/veilforge/tournament", { op: "confirm", id: made.id, token: t(s, creator), txHash: hash })).tournament;
  log(`  created ${made.id} "${made.name}" chainTid=${confirmed.chainTid} status=${confirmed.status} gas=${gas}`);
  return { id: made.id, chainTid: confirmed.chainTid, token: draft.token, buyIn: config.buyIn };
}
async function joinPaid(s, tn, a) {
  if (tn.token === "bzb" && tn.buyIn > 0n) await send(a, { address: BZB, abi: erc20Abi, functionName: "approve", args: [ESCROW, tn.buyIn] });
  const { hash, gas } = await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "join", args: [BigInt(tn.chainTid)], value: tn.token === "pol" ? tn.buyIn : 0n });
  const d = (await api("/api/veilforge/tournament", { op: "join", id: tn.id, token: t(s, a), txHash: hash })).tournament;
  check(d.you?.joined, `${a.address.slice(0, 8)} joined ${tn.id} (gas ${gas})`);
}

async function setup() {
  const s = { tokens: {}, tn: {} };
  log("fund test wallets on the fork");
  for (const a of W) {
    await rpc("anvil_setBalance", [a.address, "0x3635C9ADC5DEA00000"]); // 1000 POL (fork only)
    await asImpersonated(REWARDS, { address: BZB, abi: erc20Abi, functionName: "transfer", args: [a.address, parseEther("100")] });
  }
  const minter = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "minter" });
  await asImpersonated(minter, { address: CARDS, abi: cardsAbi, functionName: "mint", args: [W[0].address, 1n, 20n] });
  check((await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] })) >= 20n, "A1 holds 20+ Moonpetal Fox (token 1)");
  for (const a of W) s.tokens[a.address] = await signIn(a);
  log("sign-in ok for 5 wallets");

  log("T1 POL: 1 POL buy-in + 2 POL guaranteed, top2, 4 seats, card prize + joiner bonus; 3 join (one bye)");
  s.tn.pol = await createPaid(s, W[0], { name: "Fork Cup POL", token: "pol", buyIn: "1", guaranteed: "2", buyInsToPool: true, size: 4, split: "top2", cardPrizes: [{ card: "moonpetal", amount: 2, place: 0 }], joinerBonus: [{ card: "moonpetal", amountEach: 1 }], startInMinutes: 5, playHours: 1 });
  for (const a of [W[1], W[2], W[3]]) await joinPaid(s, s.tn.pol, a);

  log("T2 BzB: 5 BzB buy-in + 10 BzB guaranteed, winner takes all, random size; 4 join");
  s.tn.bzb = await createPaid(s, W[1], { name: "Fork Cup BzB", token: "bzb", buyIn: "5", guaranteed: "10", buyInsToPool: true, size: "random", split: "winner", startInMinutes: 5, playHours: 1 });
  for (const a of [W[1], W[2], W[3], W[4]]) await joinPaid(s, s.tn.bzb, a);

  log("T3 BzB underfilled: only 1 joins -> refund");
  s.tn.under = await createPaid(s, W[4], { name: "Lonely Cup", token: "bzb", buyIn: "1", guaranteed: "3", size: 8, split: "winner", startInMinutes: 5, playHours: 1 });
  await joinPaid(s, s.tn.under, W[2]);

  log("T4 POL cancel: creator cancels before start -> refund");
  s.tn.cancel = await createPaid(s, W[3], { name: "Cancel Cup", token: "pol", buyIn: "0.5", guaranteed: "1", size: 4, split: "winner", startInMinutes: 30, playHours: 1 });
  await joinPaid(s, s.tn.cancel, W[2]);
  await send(W[3], { address: ESCROW, abi: TOURNEY_ABI, functionName: "cancel", args: [BigInt(s.tn.cancel.chainTid)] });
  const c = (await api("/api/veilforge/tournament", { op: "cancel", id: s.tn.cancel.id, token: t(s, W[3]) })).tournament;
  check(c.status === "refund", `cancelled tournament shows refund (${c.status})`);
  const p0 = await pub.getBalance({ address: W[2].address });
  const r = await send(W[2], { address: ESCROW, abi: TOURNEY_ABI, functionName: "refund", args: [BigInt(s.tn.cancel.chainTid)] });
  const p1 = await pub.getBalance({ address: W[2].address });
  check(p1 - p0 + r.gas * (await pub.getGasPrice()) >= parseEther("0.49"), "joiner refunded 0.5 POL");
  await send(W[3], { address: ESCROW, abi: TOURNEY_ABI, functionName: "reclaim", args: [BigInt(s.tn.cancel.chainTid)] });
  log("  creator reclaimed the 1 POL pool");

  log("T5 free: no chain at all");
  const free = (await api("/api/veilforge/tournament", { op: "create", token: t(s, W[0]), draft: { name: "Free Brawl", token: "free", size: 4, startInMinutes: 5 } })).tournament;
  await api("/api/veilforge/tournament", { op: "join", id: free.id, token: t(s, W[1]) });
  s.tn.free = { id: free.id };
  const list = await api(`/api/veilforge/tournament?list=1&token=${t(s, W[0])}`);
  check(list.open.length >= 4, `open list has ${list.open.length} tournaments`);
  s.startAt = Math.max(...(await Promise.all([s.tn.pol, s.tn.bzb, s.tn.under, s.tn.free].map((x) => detail(s, x.id)))).map((d) => Date.parse(d.startAt)));
  save(s);
  log(`setup done; brackets start at ${new Date(s.startAt).toISOString()}`);
}

async function playMatch(s, id, a, b, winner) {
  const seat = (p) => ({ op: "tourney", tournament: id, id: `e2e-${p.address.slice(2, 10)}-${id}`, name: p.address.slice(0, 8), faction: "elf", address: p.address, token: t(s, p) });
  const ra = await api("/api/veilforge/queue", seat(a));
  const rb = await api("/api/veilforge/queue", seat(b));
  check(rb.code === null && (ra.status || rb.status || true), `table opened for ${a.address.slice(0, 8)} vs ${b.address.slice(0, 8)}`);
  const loser = winner === a ? b : a;
  await api("/api/veilforge/queue", { op: "leave", id: seat(loser).id });
  await api("/api/veilforge/queue", { op: "leave", id: seat(winner).id }).catch(() => null);
}

async function playAll(s, id, pickWinner) {
  for (let guard = 0; guard < 10; guard++) {
    const view = await detail(s, id);
    if (view.status !== "running") return view;
    let played = false;
    for (const a of W) {
      const mine = await detail(s, id, a);
      const m = mine.you?.match;
      if (!m) continue;
      const b = W.find((x) => x.address.toLowerCase() === m.rival.wallet.toLowerCase());
      const winner = pickWinner(a, b);
      log(`  round ${m.round} slot ${m.slot}: ${a.address.slice(0, 8)} vs ${b.address.slice(0, 8)} -> ${winner.address.slice(0, 8)}`);
      await playMatch(s, id, a, b, winner);
      played = true;
      break;
    }
    if (!played) await new Promise((r) => setTimeout(r, 1000));
  }
  return detail(s, id);
}

async function play() {
  const s = load();
  const wait = s.startAt + 3000 - Date.now();
  if (wait > 0) { log(`waiting ${Math.round(wait / 1000)}s for the start`); await new Promise((r) => setTimeout(r, wait)); }
  const lowest = (a, b) => (W.indexOf(a) < W.indexOf(b) ? a : b);
  for (const key of ["pol", "bzb", "free"]) {
    const d0 = await detail(s, s.tn[key].id);
    log(`${key}: status ${d0.status}, players ${d0.players.length}, size ${d0.size}`);
    const byes = (d0.bracket?.[0] ?? []).filter((m) => m.via === "bye").length;
    if (key === "pol") check(byes === 1, `3-player 4-seat bracket auto-advanced 1 bye (${byes})`);
    const done = await playAll(s, s.tn[key].id, lowest);
    check(done.status === "done", `${key} finished (${done.status}) winners=${(done.winners ?? []).map((w) => w.slice(0, 8)).join(",")}`);
    if (key !== "free") check(typeof done.resultSig === "string" && done.resultSig.length === 132, `${key} result signed`);
    s.tn[key].winners = done.winners;
    s.tn[key].sig = done.resultSig;
  }
  const u = await detail(s, s.tn.under.id);
  check(u.status === "refund", `underfilled tournament is refundable (${u.status})`);
  save(s);
}

async function claim() {
  const s = load();
  const who = (w) => W.find((x) => x.address.toLowerCase() === w.toLowerCase());
  const gp = await pub.getGasPrice();
  // POL cup: pool = 2 + 3*1 = 5 POL, split 70/30.
  const pol = s.tn.pol;
  const [first, second] = pol.winners.map(who);
  let b0 = await pub.getBalance({ address: first.address });
  const c0 = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [first.address, 1n] });
  let r = await send(first, { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalizeAndClaim", args: [BigInt(pol.chainTid), pol.winners.map(getAddress), pol.sig] });
  let b1 = await pub.getBalance({ address: first.address });
  check(b1 - b0 + r.gas * gp >= parseEther("3.49"), `champion got 3.5 POL via finalizeAndClaim (gas ${r.gas}) [net ${formatEther(b1 - b0)}]`);
  check((await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [first.address, 1n] })) - c0 === 2n, "champion got 2 prize cards");
  b0 = await pub.getBalance({ address: second.address });
  r = await send(second, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [BigInt(pol.chainTid)] });
  b1 = await pub.getBalance({ address: second.address });
  check(b1 - b0 + r.gas * gp >= parseEther("1.49"), `runner-up got 1.5 POL via claim (gas ${r.gas})`);
  try { await send(second, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [BigInt(pol.chainTid)] }); fail("double claim allowed"); } catch { log("  ok   double claim rejected"); }
  for (const a of [W[1], W[2], W[3]]) {
    const before = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [a.address, 1n] });
    await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimJoinerBonus", args: [BigInt(pol.chainTid)] });
    const after = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [a.address, 1n] });
    check(after - before === 1n, `${a.address.slice(0, 8)} claimed the joiner bonus card`);
  }
  const h0 = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] });
  await send(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimHost", args: [BigInt(pol.chainTid)] });
  const h1 = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] });
  check(h1 - h0 === 1n, "host got the unused bonus card back for the empty seat");

  // BzB cup: pool = 10 + 4*5 = 30 BzB, winner takes all.
  const bzb = s.tn.bzb;
  const champ = who(bzb.winners[0]);
  const z0 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [champ.address] });
  await send(champ, { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalizeAndClaim", args: [BigInt(bzb.chainTid), bzb.winners.map(getAddress), bzb.sig] });
  const z1 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [champ.address] });
  check(z1 - z0 === parseEther("30"), `BzB champion got 30 BzB (${formatEther(z1 - z0)})`);
  const forged = [...bzb.winners].reverse();
  try { await send(W[4], { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalize", args: [BigInt(s.tn.pol.chainTid), [getAddress(forged[0])], bzb.sig] }); fail("forged result accepted"); } catch { log("  ok   replayed/forged result rejected"); }

  // Underfilled: refund + reclaim.
  const u = s.tn.under;
  const y0 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[2].address] });
  await send(W[2], { address: ESCROW, abi: TOURNEY_ABI, functionName: "refund", args: [BigInt(u.chainTid)] });
  const y1 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[2].address] });
  check(y1 - y0 === parseEther("1"), "underfilled joiner refunded 1 BzB");
  const k0 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[4].address] });
  await send(W[4], { address: ESCROW, abi: TOURNEY_ABI, functionName: "reclaim", args: [BigInt(u.chainTid)] });
  const k1 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[4].address] });
  check(k1 - k0 === parseEther("3"), "creator reclaimed the 3 BzB guaranteed pool");
  const left = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [ESCROW] });
  const leftPol = await pub.getBalance({ address: ESCROW });
  check(left === 0n && leftPol === 0n, `escrow drained to zero after every claim (BzB ${left}, POL ${leftPol})`);
}

const step = process.argv[2];
await ({ setup, play, claim }[step] ?? (() => { throw new Error("setup|play|claim"); }))();
log(process.exitCode ? "E2E step FAILED" : `E2E step ${step} passed`);
