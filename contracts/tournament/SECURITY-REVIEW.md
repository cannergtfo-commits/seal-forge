# TournamentEscrow — INTERNAL security review

> **Update (2026-12-06, review round 2).** The head of security reviewed this contract over 7 passes (report: `tournament-escrow-review.md`, NO-GO with 3 mediums). The fixes are merged on this branch: per-tournament signer binding (M-2), an owner-veto review window of 6 hours before any payout (M-1), settled-block entrant reads (M-3), plus L-1, L-2, L-4, L-5, L-6 (table at the end). **Internal finding 2 below is REVERSED**: re-signing with the new key after a rotation is exactly the attack M-2 describes, so the server no longer does it. A rotation now makes unfinalized tournaments refund-only (100% back). The external audit is still recommended.

> **This is an INTERNAL review by the Seal Forge dev agent, not an independent audit.**
> The contract holds player funds. **An external audit by an independent firm is still recommended before any Polygon mainnet deploy.**

- Scope: `src/TournamentEscrow.sol` (Solidity 0.8.24, OpenZeppelin v5.1.0, non-upgradeable), `script/DeployTournamentEscrow.s.sol`, plus the game-server code that signs results (`src/veil/tournaments.ts`, `src/veil/tournament-chain.ts`) and the reward gate in `src/veil/rooms.ts`.
- Out of scope / untouched: VeilRewards `0xc802…65cf`, SealGift `0xB1f8…e6a2`, BzB `0x462D…5807`, the card contracts, and the existing RPC config.
- Date: 2026-12-06 (America/Los_Angeles). Branch `feat/tournaments`, PR #32.

## Configuration under review
| Item | Value |
|---|---|
| Owner | Safe `0x0ab735d83b522D57fBf333F39737a56Dd7F83B56` (Safe v1.4.1, 2-of-2, Polygon). Deploy script refuses an EOA owner unless `ALLOW_EOA_OWNER=1` (local tests only). |
| Owner powers | rotate results signer (old one retired for good); pause **creation** only. No withdraw, no upgrade, `renounceOwnership` reverts. |
| Platform fee | **5 bps (0.05%)**, immutable, max cap 500 bps. Taken from buy-ins only, once, at `finalize`. Never from creator-guaranteed prizes, never from refunds (refunds are 100%). Rounds down. |
| Fee recipient | Immutable; defaults to the owner Safe. Pulled with `claimFees(token)`; only the recipient can call it. |
| Results signer | Dedicated fresh key held by the game server (not the keeper, not the owner, not the fee recipient; the script enforces this). |

## Method
1. Manual line-by-line review against the checklist below.
2. Static analysis: **Slither 0.11.6** (102 detectors) and **Aderyn 0.6.8**.
3. Tests: 38 unit/edge tests, 8 fee tests (incl. a fee-conservation fuzz), and a stateful **invariant suite** (256 runs × depth 150 = 38,400 random calls, `fail_on_revert = true`, 0 reverts) with a handler that drives create / join / warp / cancel / finalize (signed) / claim / claimHost / refund / reclaim / claimFees across 6 actors, POL and BzB. Invariants: for each token, **escrow balance == exactly what it owes** (fees accrued + unclaimed prize shares + unclaimed host take + unrefunded buy-ins + unreclaimed guarantees), and fee config fixed at 5 bps. Every handler action is exercised (logged in `afterInvariant`).

## Findings
| # | Finding | Severity | Status / fix | Test |
|---|---|---|---|---|
| 1 | Tournament-table wins (`#` codes) went through the normal reward path and could be farmed for VeilRewards vouchers / daily BzB win slots (play your own alt in a private bracket). | **Medium** (economic, server-side) | **Fixed.** `#` rooms are flagged `noPrize`: XP still granted, `rewardGate` is `none`, `claimFor`/`scoredPrizeFor` never reserve a prize or take a daily-win slot, API returns 400. VeilRewards and the ranked/friend path are unchanged. | `src/veil/tourney-rewards.test.ts` |
| 2 | After `setResultsSigner` rotation, tournaments bound to the retired signer can no longer be finalized. | Low (operational) | **Reversed by M-2.** The earlier fix (server re-signs with the new key) let a new signer decide results of tournaments players joined under another key. Now each tournament is bound to its creation-time signer; after a rotation it refunds 100% (`isRefundable`), the server shows `refund / signer-retired` and does not re-sign. | `tournaments.test.ts` (rotation → refund, no re-sign); `AuditPoC.t.sol`; e2e `rotate` |
| 3 | `cancel` / `cancelWithSignature` were not `nonReentrant`. No external call path was found that could exploit this. | Informational | **Fixed** (defence in depth). | existing cancel tests |
| 4 | `_claim` transferred card prizes for one place before marking later places claimed (Slither `reentrancy-no-eth`). Not exploitable (function is `nonReentrant`, winners are distinct), but not CEI. | Informational | **Fixed.** Mark all places + compute total first, then send cards, then pay. | `test_cardHookReentryBlocked_andOnlyHurtsItself` |
| 5 | Aderyn H-1 "state change after external call" in `createTournament` (`_acceptingCards = false` after pulling cards). | False positive | Function is `nonReentrant`; the flag only gates `onERC1155Received` from allow-listed card contracts with `operator == escrow`. | `test_cardHookReentryBlocked_andOnlyHurtsItself` |
| 6 | Aderyn H-2 unsafe downcast `uint128(pool)`. | False positive | `buyIn`, `guaranteed` ≤ `uint96.max`, ≤ 64 players ⇒ pool < 2^103. | config-bounds tests |

## Checklist results
| Area | Result |
|---|---|
| Reentrancy | All state-changing externals are `nonReentrant`; claims follow CEI; POL sent with `call` after state updates; card hooks can only re-enter into a revert. |
| Signature replay / malleability / cross-chain | EIP-712 domain `SealForgeTournaments` v1 includes `chainId` and `verifyingContract` (OZ rebuilds it if chainId changes, e.g. on a fork). `Result` and `Cancel` are bound to the tournament id and are single-use by status. OZ `ECDSA.tryRecover` rejects high-s and 64-byte compact sigs. Signatures from the wrong signer, other tournament, other contract or other chain are rejected (tests). |
| Rounding & dust | Shares round down; the champion receives the remainder so `sum(shares) == pool` exactly. Fee rounds down (999 wei × 2 entrants → 0 fee). Invariant shows balance == owed with **zero** dust left after all claims. |
| Native vs ERC20 separation | Per-tournament token is POL or BzB only. POL paths require `msg.value == amount`; BzB paths require `msg.value == 0` and measure received balance (fee-on-transfer rejected). Fees are tracked per token. Separate invariants per token. |
| 721/1155 hook griefing | Only allow-listed Seal Forge 1155 editions; unsolicited 1155/721 transfers are rejected. A winner contract that reverts in `onERC1155Received` or can't receive POL only blocks **its own** claim; other winners, refunds and fees are unaffected. |
| DoS with many joiners | Max 64 seats; no loop over entrants anywhere (pull-based refunds/claims). Loops are over ≤ 8 places / ≤ 8 card entries. 64-seat bracket: finalize < 400k gas, claim < 150k gas (test). |
| Pause semantics | Pause blocks **only** new tournaments. Joining, finalizing, claiming, refunding, reclaiming and fee claims keep working, so funds can never be frozen by the owner. |
| Cancel/refund races | Creator cancel only before start; signer cancel only while Open; finalize only in `[start, start+window)`; refunds only after cancel, underfill at start, or window expiry without a result. States are mutually exclusive. |
| Timestamp edges | join `< start` ≤ finalize `< start + window` ≤ expiry-refund; boundaries tested at exactly `start-1`, `start`, `start+window-1`, `start+window`. |
| Signer rotation | Old signer retired permanently (can't be re-set). Unfinalized tournaments bound to it become refund-only (see the update note above); finalized ones are unaffected. |
| Stuck funds | Every path that takes funds has an exit: pay-out, host take, refund, reclaim, fee claim. Invariant confirms balance == owed at every step. |

## Slither summary (after fixes)
20 informational / low results, all reviewed:
`arbitrary-send-eth` (only pays `msg.sender` or the immutable fee recipient), `calls-loop` (bounded ≤ 8), `reentrancy-benign` (`_acceptingCards` flag, under `nonReentrant`), `uninitialized-local` (intentional zero init), `unused-return` (`tryRecover` error is checked via the address), `timestamp` (by design), `cyclomatic-complexity`, `low-level-calls` (POL `call`). No medium/high remain.

## Remaining risks (accepted, documented)
1. **Trusted results signer.** It can choose winners among *entrants* (or cancel → full refunds) for tournaments inside their play window. A bad result can be vetoed by the Safe inside the 6-hour review window (then everyone is refunded 100%), so a leaked key can delay or cancel a payout but not complete a theft unless the Safe misses the window; see `docs/tournament-runbook.md`. It can't send funds to a non-entrant. Mitigation: dedicated key, file mode 0600, rotate via Safe on any doubt.
2. **Sybil entrants.** A player can fill seats with alts and win their own tournament; the server picks winners from played matches. Economic exposure is limited to the players' own buy-ins plus any creator guarantee; no VeilRewards exposure (finding 1).
3. **Stray direct transfers** of POL (e.g. `selfdestruct`), BzB or NFTs sent outside the contract's functions are unrecoverable (no admin sweep, by design). Payouts are unaffected.
4. **Unclaimed prizes and refunds are held forever**; there is no expiry or sweep.
5. A winner that is a contract unable to receive POL / 1155 cannot claim (only hurts itself).
6. **Fee recipient and fee bps are immutable**; changing them needs a redeploy.
7. **Host-take mode** (buy-ins to the host instead of the pool) relies on the UI disclosing it clearly; the UI does.
8. A **pre-signed cancel** has no expiry while the tournament is Open (the server does not pre-sign cancels).
9. A finalize racing the window end loses (tx after `start+window` reverts → refunds).
10. Polygon validator timestamp drift (seconds) around boundaries.
11. **No external audit yet** — strongly recommended before mainnet.

## Round 2 status (head-of-security findings)
| ID | Finding | Status | Evidence |
|---|---|---|---|
| M-1 | Signer key holder could take the pool of every joinable tournament with no review window | **Fixed**: `finalize` starts a `resultDelay` window (6 h default, ≥ 1 h enforced on 137, ≤ 7 d); nothing is claimable before `claimableAt`; owner-only `vetoResult` cancels inside the window (100% refunds, no fee). The owner still cannot move funds. | `AuditPoC.t.sol`, invariants with veto, e2e `veto` |
| M-2 | Signer rotation let the new signer decide old tournaments | **Fixed**: `signerOf[id]` fixed at creation; retired bound signer ⇒ refundable, joins stop; server signs only when `signerOf(id)` is its key | contract + server tests, e2e `rotate` |
| M-3 | Entrants read from a reorgable head | **Fixed**: server seeds paid brackets from a settled block (`finalized` tag, else head − 128) past start, refuses incomplete scans | `tournaments.test.ts`, `tournament-chain` |
| L-1 | Contract winner without ERC-1155 receiver could not claim tokens | **Fixed**: `claimTokensOnly` + `claimCards` (cards stay pending; `CardsClaimed`) | `test_fix_L1_*`, invariants (liabilities include pending cards), e2e `claim` |
| L-2 | Host-take with a dust guarantee | **Fixed** on chain (`guaranteed ≥ buyIn × minPlayers` when buy-ins go to the host), in the server, and with a UI warning | `test_fix_L2_*`, validateDraft tests, e2e `setup` |
| L-3 | Deploy overrides not pinned on 137 | **Fixed** (`3ffdf42`): Safe, tokens and cards pinned, threshold ≥ 2 checked, `ALLOW_CUSTOM_OWNER` needed to deviate | deploy script |
| L-4 | Queue seat ids guessable | **Fixed**: HMAC seat ids bound to the session wallet, checked on every queue call and poll | `seat-token.test.ts`, e2e (forged and stolen seat refused) |
| L-5 | Public GET triggered chain RPC and was unthrottled | **Fixed**: per-IP/per-wallet rate limits (per process), background scheduler, cached chain reads | `rate-limit.test.ts` |
| L-6 | Duplicate `chain_tid` rows, racy critical sections | **Fixed**: unique index on `(chain_id, escrow, chain_tid)` (migration 0021), DB lease + compare-and-set (the pool has no transactions) | `tournaments-db.test.ts` |
| L-7 | 2-of-2 Safe has no liveness margin | **Open (ops)**: move to 2-of-3 with hardware keys before the first paid tournament; steps in `docs/tournament-runbook.md` | runbook |
| I-6 | Veto / rotation refunds give owner-affiliated entrants a free option | **Residual**: veto policy published (veto only on mismatch or key misuse, every veto logged) and the monitor alerts | runbook |
| I-1 | Results signer is a hot key | **Open (accepted)**: mitigated by the veto window and the monitor; move to a KMS/HSM if volume grows | runbook |



## Round 2 re-review (head of security, `b568e2c`): verdict conditional GO for the code only, with the fixes below
| ID | Finding | Status | Evidence |
|---|---|---|---|
| R2-M1 | A settled block that predates the create tx reads as "0 entrants" and marks a full paid tournament `refund/underfilled` (the e2e flake) | **Fixed** `c02c135`: `chainEntrants` throws (postpone) when the tournament is absent at the settled block; `tickLocked` postpones instead of refunding while verified joiners are missing; lease expiry uses the DB clock | `tournament-chain.test.ts`, `tournaments.test.ts`; fork e2e re-run with `anvil --block-time 2` |
| R2-L1 | Mainnet `RESULT_DELAY` floor was 1 h | **Fixed** `e6c5cae`: at least 6 h on chain 137 | deploy script |
| R2-L2 | The rate limiter trusted client-supplied IP headers; a missing header shared one bucket; the key table was cleared wholesale | **Fixed**: keys use the socket peer; a proxy header is honoured only when `TRUSTED_PROXY_HEADER` is set **and** the peer is in `TRUSTED_PROXY_IPS` (default loopback); `x-forwarded-for` uses the last hop; IPv6 by /64; oldest-first eviction. Deploy templates: Caddy overwrites `X-Real-IP`, node binds `127.0.0.1`. | `rate-limit.test.ts`; fork e2e spoof test (150 GETs with rotating spoofed headers from one socket get 429s) |
| R2-L3 | Webhook fire-once; the cursor scanned to the head (reorg); the monitor is not independent | **Fixed (code)**: durable webhook delivery with exponential backoff (migration 0022), scans stop `TOURNEY_MONITOR_CONFIRMATIONS` behind the head (default 20), and `scripts/tourney-watcher.mjs` is an independent watcher (RPC + public API, own webhook retry, state file, exit codes). **Hosting the watcher is the owner's task.** | `tournament-monitor.test.ts`, `scripts/tourney-watcher.test.mjs`; fork e2e: the watcher flags the forged result |
| R2-I1..I5 | claimCards without a `claimableAt` check (unreachable today), stranded cards for non-receiver wallets, session token in the query string, floor ignores card prizes, lease not renewed | **Accepted / documented** (no contract change after the audited build) | review report |

### Items that are the owner's, not code
1. Move the Safe from 2-of-2 to 2-of-3 with hardware keys (runbook), before the first paid tournament (L-7).
2. Independent external audit (still recommended; this is internal review plus the head of security's review).
3. Apply the proxy config on the droplet (re-run `deploy/host.sh`, reload Caddy, verify the node port is loopback only) and set `TRUSTED_PROXY_HEADER`.
4. Host the independent watcher on another machine with a paging webhook and a dead-man's switch.
5. Deploy the escrow (Safe-owned, fresh results signer, `RESULT_DELAY` ≥ 6 h) only after the above; nothing has been deployed or broadcast.
