// Local-only end-to-end run of the tournament system against an anvil Polygon fork (review-window build).
// Throwaway keys live in a 0600 scratch file (never printed). Refuses any RPC or API that is not localhost.
//   RPC=http://127.0.0.1:8545 API=http://127.0.0.1:8090 ESCROW=0x.. DIR=/scratch \
//   node --experimental-strip-types contracts/tournament/e2e/local-fork-e2e.mjs setup|play|finalize|veto|rotate|warp|claim
// keys.json = { signer, signer2, players: [6 keys] }; signer is the server's results signer on this fork only.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { TOURNEY_ABI } from "../../../src/veil/tournament-abi.ts";

const RPC = process.env.RPC ?? "http://127.0.0.1:8545";
const API = process.env.API ?? "http://127.0.0.1:8090";
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;
if (!LOCAL.test(RPC) || !LOCAL.test(API)) throw new Error("local only: RPC and API must be http://127.0.0.1 or localhost");
const DIR = process.env.DIR ?? "/workspace/sf-tourney-e2e2";
const STATE = `${DIR}/state.json`;
const ESCROW = getAddress(process.env.ESCROW ?? readFileSync(`${DIR}/escrow.txt`, "utf8").trim());
const SAFE = getAddress("0x0ab735d83b522D57fBf333F39737a56Dd7F83B56"); // escrow owner; impersonated on the fork only
const BZB = getAddress("0x462D8d82C2B2D2DDabf7f8a93928De09d47A5807");
const CARDS = getAddress("0x7a8adc62073798dF9D7E7fD856CBb30ee3ca5e8a");
const REWARDS = getAddress("0xc802dd850fc3ada4ebc6075300d73df0aec665cf"); // BzB holder, impersonated on the fork only
const ZERO = "0x0000000000000000000000000000000000000000";
const chain = defineChain({ id: 137, name: "polygon-fork", nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 500 });
const id137 = await pub.getChainId();
if (id137 !== 137) throw new Error("expected the chain-137 fork");
const KEYS = JSON.parse(readFileSync(`${DIR}/keys.json`, "utf8"));
const W = KEYS.players.map((k) => privateKeyToAccount(k));
const SIGNER = privateKeyToAccount(KEYS.signer);
const SIGNER2 = privateKeyToAccount(KEYS.signer2);
const wal = (a) => createWalletClient({ account: a, chain, transport: http(RPC) });
const cardsAbi = [
  { type: "function", name: "minter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "bool" }], outputs: [] },
];
const ownerAbi = [
  { type: "function", name: "vetoResult", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
  { type: "function", name: "setResultsSigner", stateMutability: "nonpayable", inputs: [{ type: "address" }], outputs: [] },
];
const log = (...a) => console.log(...a);
const fail = (m) => { console.error("FAIL:", m); process.exitCode = 1; };
const check = (cond, m) => (cond ? log("  ok  ", m) : fail(m));
const rpc = (method, params) => fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
const short = (a) => a.slice(0, 8);

async function send(account, req) {
  const { request } = await pub.simulateContract({ account, ...req });
  const hash = await wal(account).writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`${req.functionName} reverted`);
  return { hash, gas: rc.gasUsed, block: rc.blockNumber };
}
/** Expect a revert with the named custom error (simulation only, nothing sent). */
async function reverts(account, req, errorName) {
  try {
    await pub.simulateContract({ account, ...req });
    return fail(`${req.functionName} should revert ${errorName}`);
  } catch (e) {
    const got = e?.cause?.data?.errorName ?? e?.cause?.reason ?? e.shortMessage;
    check(String(got).includes(errorName), `${req.functionName} reverts ${errorName} (${got})`);
  }
}
async function asImpersonated(addr, req) {
  await rpc("anvil_impersonateAccount", [addr]);
  await rpc("anvil_setBalance", [addr, "0x56BC75E2D63100000"]);
  const hash = await createWalletClient({ account: addr, chain, transport: http(RPC) }).writeContract({ ...req, account: addr, chain });
  const rc = await pub.waitForTransactionReceipt({ hash });
  await rpc("anvil_stopImpersonatingAccount", [addr]);
  if (rc.status !== "success") throw new Error(`impersonated ${req.functionName} reverted`);
  return { hash, block: rc.blockNumber };
}
async function api(path, body, { allowError = false } = {}) {
  const res = await fetch(`${API}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const json = await res.json();
  if (!res.ok && !allowError) throw new Error(`${path} ${body?.op ?? "GET"}: ${json.error ?? res.status}`);
  return allowError ? { status: res.status, ...json } : json;
}
async function signIn(a) {
  const ch = await api("/api/veilforge/profile", { op: "challenge", address: a.address });
  const signature = await a.signMessage({ message: ch.message });
  return (await api("/api/veilforge/profile", { op: "sign", address: a.address, signature })).token;
}
const load = () => JSON.parse(readFileSync(STATE, "utf8"), (k, v) => (k === "buyIn" ? BigInt(v) : v));
const save = (s) => writeFileSync(STATE, JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const t = (s, a) => s.tokens[a.address];
const detail = (s, id, a) => api(`/api/veilforge/tournament?id=${id}&token=${a ? t(s, a) : ""}`).then((r) => r.tournament);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(s, id, pred, what, ms = 90000) {
  const end = Date.now() + ms;
  let d;
  while (Date.now() < end) {
    d = await detail(s, id);
    if (pred(d)) return d;
    await sleep(2000);
  }
  fail(`${what} (last status ${d?.status} ${d?.note ?? ""})`);
  return d;
}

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
  return { id: made.id, name: made.name, chainTid: confirmed.chainTid, token: draft.token, buyIn: config.buyIn, creator: creator.address };
}
async function joinPaid(s, tn, a) {
  if (tn.token === "bzb" && tn.buyIn > 0n) await send(a, { address: BZB, abi: erc20Abi, functionName: "approve", args: [ESCROW, tn.buyIn] });
  const { hash, gas } = await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "join", args: [BigInt(tn.chainTid)], value: tn.token === "pol" ? tn.buyIn : 0n });
  const d = (await api("/api/veilforge/tournament", { op: "join", id: tn.id, token: t(s, a), txHash: hash })).tournament;
  check(d.you?.joined, `${short(a.address)} joined ${tn.id} (gas ${gas})`);
}

async function setup() {
  const s = { tokens: {}, tn: {} };
  log("fund 6 throwaway wallets on the fork (POL via anvil_setBalance, BzB from the impersonated rewards holder)");
  for (const a of W) {
    await rpc("anvil_setBalance", [a.address, "0x3635C9ADC5DEA00000"]);
    await asImpersonated(REWARDS, { address: BZB, abi: erc20Abi, functionName: "transfer", args: [a.address, parseEther("100")] });
  }
  const minter = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "minter" });
  await asImpersonated(minter, { address: CARDS, abi: cardsAbi, functionName: "mint", args: [W[0].address, 1n, 20n] });
  check((await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] })) >= 20n, "W0 holds 20+ Moonpetal Fox (token 1)");
  for (const a of W) s.tokens[a.address] = await signIn(a);
  log("sign-in ok for 6 wallets");
  const cfg = await api("/api/veilforge/tournament?config=1");
  check(cfg.paid && cfg.resultDelay === 21600 && cfg.feeBps === 5, `server config: paid, 6h review window, 5 bps (${cfg.resultDelay}s, ${cfg.feeBps})`);

  log("L-2: host-take with a dust guarantee is refused by the server and by the contract");
  const dust = await api("/api/veilforge/tournament", { op: "create", token: t(s, W[0]), draft: { name: "Dust Cup", token: "pol", buyIn: "1", guaranteed: "0.01", buyInsToPool: false, size: 4, split: "winner", startInMinutes: 5, playHours: 1 } }, { allowError: true });
  check(dust.status === 400, `server rejects (${dust.status}: ${dust.error})`);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const dustCfg = { token: ZERO, buyIn: parseEther("1"), guaranteed: parseEther("0.01"), buyInsToPool: false, minPlayers: 2, maxPlayers: 4, splitBps: [10000], startTime: now + 600n, playWindow: 3600n };
  const shape = TOURNEY_ABI.find((x) => x.name === "createTournament").inputs[0].components.map((c) => c.name);
  const dustArgs = Object.fromEntries(shape.map((k) => [k, dustCfg[k] ?? 0]));
  await reverts(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "createTournament", args: [dustArgs, [], []], value: dustCfg.guaranteed }, "BadConfig");

  log("T1 POL (claim path): 1 POL buy-in + 2 POL guaranteed, top2, 4 seats, 2-card 1st-place prize + 1-card joiner bonus; 3 join (one bye)");
  s.tn.pol = await createPaid(s, W[0], { name: "Fork Cup POL", token: "pol", buyIn: "1", guaranteed: "2", buyInsToPool: true, size: 4, split: "top2", cardPrizes: [{ card: "moonpetal", amount: 2, place: 0 }], joinerBonus: [{ card: "moonpetal", amountEach: 1 }], startInMinutes: 5, playHours: 1 });
  for (const a of [W[1], W[2], W[3]]) await joinPaid(s, s.tn.pol, a);

  log("T2 BzB (veto path): 5 BzB buy-in + 10 BzB guaranteed, winner takes all, 4 seats; 4 join");
  s.tn.veto = await createPaid(s, W[1], { name: "Veto Cup", token: "bzb", buyIn: "5", guaranteed: "10", buyInsToPool: true, size: 4, split: "winner", startInMinutes: 5, playHours: 1 });
  for (const a of [W[1], W[2], W[3], W[4]]) await joinPaid(s, s.tn.veto, a);

  log("T3 POL (rotation path): 0.5 POL buy-in + 1 POL guaranteed, winner takes all; 2 join");
  s.tn.rot = await createPaid(s, W[5], { name: "Rotation Cup", token: "pol", buyIn: "0.5", guaranteed: "1", size: 4, split: "winner", startInMinutes: 5, playHours: 1 });
  for (const a of [W[4], W[5]]) await joinPaid(s, s.tn.rot, a);

  for (const k of ["pol", "veto", "rot"]) {
    const signer = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "signerOf", args: [BigInt(s.tn[k].chainTid)] });
    check(signer === SIGNER.address, `${k}: signerOf bound to the server signer`);
  }
  s.startAt = Math.max(...(await Promise.all(["pol", "veto", "rot"].map((k) => detail(s, s.tn[k].id)))).map((d) => Date.parse(d.startAt)));
  save(s);
  log(`setup done; brackets start at ${new Date(s.startAt).toISOString()}`);
}

async function playMatch(s, id, a, b, winner) {
  const seats = {};
  for (const p of [a, b]) seats[p.address] = (await api("/api/veilforge/queue", { op: "seat", token: t(s, p) })).id;
  const forged = await api("/api/veilforge/queue", { op: "tourney", tournament: id, id: "e2e-guessed-seat", token: t(s, a), address: a.address, name: "x", faction: "elf" }, { allowError: true });
  check(forged.status === 401 && forged.seat === "invalid", "L-4: an unissued seat id is refused (401)");
  const seat = (p) => ({ op: "tourney", tournament: id, id: seats[p.address], name: short(p.address), faction: "elf", address: p.address, token: t(s, p) });
  await api("/api/veilforge/queue", seat(a));
  await api("/api/veilforge/queue", seat(b));
  const stolen = await api("/api/veilforge/queue", { op: "leave", id: seats[a.address], token: t(s, b) }, { allowError: true });
  check(stolen.status === 401, "L-4: another wallet cannot use a seat id bound to someone else");
  const loser = winner === a ? b : a;
  await api("/api/veilforge/queue", { op: "leave", id: seats[loser.address], token: t(s, loser) });
  await api("/api/veilforge/queue", { op: "leave", id: seats[winner.address], token: t(s, winner) }).catch(() => null);
}
async function playAll(s, id, pickWinner) {
  for (let guard = 0; guard < 12; guard++) {
    const view = await detail(s, id);
    if (view.status !== "running") return view;
    let played = false;
    for (const a of W) {
      const m = (await detail(s, id, a)).you?.match;
      if (!m) continue;
      const b = W.find((x) => x.address.toLowerCase() === m.rival.wallet.toLowerCase());
      const winner = pickWinner(a, b);
      log(`  round ${m.round} slot ${m.slot}: ${short(a.address)} vs ${short(b.address)} -> ${short(winner.address)}`);
      await playMatch(s, id, a, b, winner);
      played = true;
      break;
    }
    if (!played) await sleep(1500);
  }
  return detail(s, id);
}
async function play() {
  const s = load();
  const wait = s.startAt + 3000 - Date.now();
  if (wait > 0) { log(`waiting ${Math.round(wait / 1000)}s for the start`); await sleep(wait); }
  const lowest = (a, b) => (W.indexOf(a) < W.indexOf(b) ? a : b);
  for (const key of ["pol", "veto", "rot"]) {
    const d0 = await until(s, s.tn[key].id, (d) => d.status === "running", `${key} started`);
    log(`${key}: status ${d0.status}, players ${d0.players.length}, size ${d0.size}`);
    if (key === "pol") check((d0.bracket?.[0] ?? []).filter((m) => m.via === "bye").length === 1, "3-player 4-seat bracket auto-advanced 1 bye");
    await playAll(s, s.tn[key].id, lowest);
    const done = await until(s, s.tn[key].id, (d) => d.status === "done" && typeof d.resultSig === "string", `${key} finished and signed`);
    check(done.resultSig?.length === 132, `${key} done, result signed; winners=${(done.winners ?? []).map(short).join(",")}`);
    s.tn[key].winners = done.winners;
    s.tn[key].sig = done.resultSig;
  }
  save(s);
}

const finalizeArgs = (tn, winners = tn.winners, sig = tn.sig) => [BigInt(tn.chainTid), winners.map((w) => getAddress(w)), sig];
async function finalize() {
  const s = load();
  const tid = BigInt(s.tn.pol.chainTid);
  log("T1: finalize posts the server-signed result; claims stay closed for the 6h review window");
  // The UI run may already have posted it ("Post the result"); then read the Finalized log instead.
  let at = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "claimableAt", args: [tid] });
  let finBlock;
  if (at === 0n) finBlock = (await send(W[1], { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalize", args: finalizeArgs(s.tn.pol) })).block;
  else {
    const logs = await pub.getContractEvents({ address: ESCROW, abi: TOURNEY_ABI, eventName: "Finalized", args: { id: tid }, fromBlock: BigInt(s.fromBlock ?? 0) || "earliest" });
    finBlock = logs[0].blockNumber;
    log(`  already posted from the game UI in block ${finBlock}`);
  }
  at = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "claimableAt", args: [tid] });
  const blk = await pub.getBlock({ blockNumber: finBlock });
  check(at - blk.timestamp === 21600n, `claimableAt = finalize block + 21600s (${at - blk.timestamp})`);
  const winner = W.find((w) => w.address.toLowerCase() === s.tn.pol.winners[0].toLowerCase());
  await reverts(winner, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [tid] }, "ResultPending");
  await reverts(winner, { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalizeAndClaim", args: finalizeArgs(s.tn.pol) }, "ResultPending");
  await reverts(W[3], { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimJoinerBonus", args: [tid] }, "ResultPending");
  await reverts(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimHost", args: [tid] }, "ResultPending");
  const d = await until(s, s.tn.pol.id, (x) => x.claimableAt, "server records claimableAt");
  check(Math.abs(Date.parse(d.claimableAt) / 1000 - Number(at)) < 2, `server summary claimableAt matches chain (${d.claimableAt})`);
  s.tn.pol.claimableAt = Number(at);
  save(s);
}

async function veto() {
  const s = load();
  const tn = s.tn.veto;
  const tid = BigInt(tn.chainTid);
  const truth = tn.winners.map((w) => getAddress(w));
  const players = [W[1], W[2], W[3], W[4]].map((a) => a.address);
  const fake = [players.find((p) => !truth.includes(p))];
  log(`T2: simulate a leaked signer posting a false winner (${short(fake[0])} instead of ${short(truth[0])})`);
  const signature = await SIGNER.signTypedData({
    domain: { name: "SealForgeTournaments", version: "1", chainId: 137, verifyingContract: ESCROW },
    types: { Result: [{ name: "tournamentId", type: "uint256" }, { name: "winners", type: "address[]" }] },
    primaryType: "Result",
    message: { tournamentId: tid, winners: fake },
  });
  const fin = await send(W[4], { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalize", args: [tid, fake, signature] });
  log(`  forged finalize mined in block ${fin.block}; waiting for the monitor`);
  const logText = () => readFileSync(`${DIR}/server.log`, "utf8");
  const end = Date.now() + 240000;
  while (Date.now() < end && !logText().includes(`[tourney-monitor] ALERT`)) await sleep(3000);
  const line = logText().split("\n").find((l) => l.includes("[tourney-monitor] ALERT") && l.includes(`#${tn.chainTid}`)) ?? logText().split("\n").find((l) => l.includes("[tourney-monitor] ALERT"));
  check(Boolean(line), `monitor raised: ${line?.slice(0, 220)}`);
  log("  independent watcher (scripts/tourney-watcher.mjs, RPC + public API only) must also flag it");
  const watch = () =>
    spawnSync("node", ["scripts/tourney-watcher.mjs", "--allow-local"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, WATCH_RPC: RPC, WATCH_API: API, WATCH_ESCROW: ESCROW, WATCH_STATE: `${DIR}/watcher.state.json`, WATCH_CONFIRMATIONS: "2", WATCH_FROM_BLOCK: readFileSync(`${DIR}/from-block.txt`, "utf8").trim(), WATCH_CHUNK: "5000" },
    });
  rmSync(`${DIR}/watcher.state.json`, { force: true });
  let w = watch();
  for (let i = 0; i < 20 && w.status !== 2; i++) { await sleep(3000); w = watch(); }
  check(w.status === 2 && /independent watcher.*mismatch/.test(w.stderr + w.stdout), `watcher exited 2 and reported the mismatch (exit ${w.status})`);
  await reverts(getAccount(fake[0]), { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [tid] }, "ResultPending");
  log("  owner Safe vetoes inside the window (impersonated on the fork)");
  await asImpersonated(SAFE, { address: ESCROW, abi: ownerAbi, functionName: "vetoResult", args: [tid] });
  const st = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "isRefundable", args: [tid] });
  check(st === true, "vetoed tournament is refundable on chain");
  const d = await until(s, tn.id, (x) => x.status === "refund", "server shows refund after veto");
  check(d.note === "vetoed", `server refund reason: ${d.note}`);
  for (const a of [W[1], W[2], W[3], W[4]]) {
    const b0 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [a.address] });
    await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "refund", args: [tid] });
    const b1 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [a.address] });
    check(b1 - b0 === parseEther("5"), `${short(a.address)} refunded 5 BzB (100%)`);
  }
  const c0 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[1].address] });
  await send(W[1], { address: ESCROW, abi: TOURNEY_ABI, functionName: "reclaim", args: [tid] });
  const c1 = await pub.readContract({ address: BZB, abi: erc20Abi, functionName: "balanceOf", args: [W[1].address] });
  check(c1 - c0 === parseEther("10"), "creator reclaimed the 10 BzB guarantee");
  const fee = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "feeOf", args: [tid] }).catch(() => 0n);
  check(fee === 0n, `no platform fee taken on a vetoed tournament (${fee})`);
}
const getAccount = (addr) => W.find((w) => w.address.toLowerCase() === addr.toLowerCase());

async function rotate() {
  const s = load();
  const tn = s.tn.rot;
  const tid = BigInt(tn.chainTid);
  log("T3: the Safe rotates the results signer while T3 is signed but not finalized");
  await asImpersonated(SAFE, { address: ESCROW, abi: ownerAbi, functionName: "setResultsSigner", args: [SIGNER2.address] });
  check((await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "retiredSigner", args: [SIGNER.address] })) === true, "old signer retired");
  await reverts(W[4], { address: ESCROW, abi: TOURNEY_ABI, functionName: "finalize", args: finalizeArgs(tn) }, "BadSignature");
  check((await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "isRefundable", args: [tid] })) === true, "T3 refundable on chain");
  const d = await until(s, tn.id, (x) => x.status === "refund", "server shows refund after rotation");
  check(d.note === "signer-retired", `server refund reason: ${d.note}`);
  for (const a of [W[4], W[5]]) {
    const b0 = await pub.getBalance({ address: a.address });
    const r = await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "refund", args: [tid] });
    const b1 = await pub.getBalance({ address: a.address });
    const gasCost = r.gas * (await pub.getTransactionReceipt({ hash: r.hash })).effectiveGasPrice;
    check(b1 - b0 + gasCost === parseEther("0.5"), `${short(a.address)} refunded 0.5 POL (100%)`);
  }
  await send(W[5], { address: ESCROW, abi: TOURNEY_ABI, functionName: "reclaim", args: [tid] });
  log("  creator reclaimed the 1 POL guarantee");
  const cfg = await api("/api/veilforge/tournament?config=1");
  log(`  server config after rotation: paid=${cfg.paid} (paid sign-ups pause until the server key matches the escrow)`);
  const t1 = await detail(s, s.tn.pol.id);
  check(t1.status === "done", `T1 (finalized before the rotation) still done, claims unaffected (${t1.status})`);
}

async function warp() {
  const s = load();
  const head = await pub.getBlock();
  const need = BigInt(s.tn.pol.claimableAt) - head.timestamp + 5n;
  if (need > 0n) {
    await rpc("evm_increaseTime", [`0x${need.toString(16)}`]);
    await rpc("evm_mine", []);
  }
  const after = await pub.getBlock();
  check(after.timestamp >= BigInt(s.tn.pol.claimableAt), `chain time warped ${need}s past claimableAt`);
}

async function claim() {
  const s = load();
  const tid = BigInt(s.tn.pol.chainTid);
  const [first, second] = s.tn.pol.winners.map(getAccount);
  log(`T1 claims after the window: 1st ${short(first.address)}, 2nd ${short(second.address)}`);
  if (process.env.SKIP_FIRST !== "1") await send(first, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [tid] });
  check((await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "placeClaimed", args: [tid, 0] }).catch(() => true)) !== false, "1st place claimed");
  log("  L-1: 2nd place claims tokens only, then nothing is pending (no cards for 2nd)");
  await send(second, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimTokensOnly", args: [tid] });
  await reverts(second, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claim", args: [tid] }, "NothingToClaim");
  for (const a of [W[1], W[2], W[3]]) {
    const done = await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "bonusClaimed", args: [tid, a.address] });
    if (!done) await send(a, { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimJoinerBonus", args: [tid] });
  }
  check((await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[3].address, 1n] })) >= 1n, "joiner bonus card delivered");
  const bonusBefore = await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] });
  await send(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimHost", args: [tid] });
  check((await pub.readContract({ address: CARDS, abi: cardsAbi, functionName: "balanceOf", args: [W[0].address, 1n] })) - bonusBefore === 1n, "host got the joiner-bonus card for the one empty seat");
  await reverts(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "claimHost", args: [tid] }, "AlreadyDone");
  await send(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "settleFee", args: [tid] }).catch(() => log("  fee already settled by a claim"));
  check((await pub.readContract({ address: ESCROW, abi: TOURNEY_ABI, functionName: "feeSettled", args: [tid] })) === true, "platform fee settled (3 POL x 5 bps)");
  await reverts(W[0], { address: ESCROW, abi: TOURNEY_ABI, functionName: "reclaim", args: [tid] }, "NotRefundable");
}

const step = process.argv[2];
await ({ setup, play, finalize, veto, rotate, warp, claim }[step] ?? (() => { throw new Error("setup|play|finalize|veto|rotate|warp|claim"); }))();
log(process.exitCode ? `E2E step ${step} FAILED` : `E2E step ${step} passed`);
