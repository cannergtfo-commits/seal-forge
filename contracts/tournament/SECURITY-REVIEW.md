# TournamentEscrow — INTERNAL security review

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
| 2 | After `setResultsSigner` rotation, results already signed by the retired key for still-open tournaments could no longer be posted; those tournaments would fall through to refunds instead of paying winners. | Low (operational) | **Fixed.** The server re-derives the signature every tick for finished paid tournaments and replaces it if it changed. | `src/veil/tournaments.test.ts` (re-sign after rotation) |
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
| Signer rotation | Old signer retired permanently (can't be re-set). Open tournaments keep working because the server re-signs with the new key (finding 2). |
| Stuck funds | Every path that takes funds has an exit: pay-out, host take, refund, reclaim, fee claim. Invariant confirms balance == owed at every step. |

## Slither summary (after fixes)
20 informational / low results, all reviewed:
`arbitrary-send-eth` (only pays `msg.sender` or the immutable fee recipient), `calls-loop` (bounded ≤ 8), `reentrancy-benign` (`_acceptingCards` flag, under `nonReentrant`), `uninitialized-local` (intentional zero init), `unused-return` (`tryRecover` error is checked via the address), `timestamp` (by design), `cyclomatic-complexity`, `low-level-calls` (POL `call`). No medium/high remain.

## Remaining risks (accepted, documented)
1. **Trusted results signer.** It can choose winners among *entrants* (or cancel → full refunds) for tournaments inside their play window. It can't send funds to a non-entrant. Mitigation: dedicated key, file mode 0600, rotate via Safe on any doubt.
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
