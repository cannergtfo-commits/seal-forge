# TournamentEscrow

New, standalone escrow for Seal Forge tournaments. It does **not** touch VeilRewards, SealGift, BzB or the card contracts; it only *holds* BzB / POL / ERC-1155 cards that players and hosts send it.

**This contract holds player funds.** An internal review is in [`SECURITY-REVIEW.md`](SECURITY-REVIEW.md); an independent external audit is still recommended before any mainnet deploy.

## Trust model
- Non-upgradeable. No admin withdrawal. The owner can only (a) rotate the results signer (old signer retired permanently) and (b) pause *creation* of new tournaments. `renounceOwnership` reverts.
- A dedicated results signer (EIP-712 `Result(uint256 tournamentId,address[] winners)`) is trusted to report the correct winners. A compromised signer can mis-award prizes of open tournaments inside their play window, so use a fresh key (not the keeper) and rotate on any doubt. It can never withdraw to itself unless it is also an entrant.
- **Review window:** `finalize` posts the signed result and starts a `resultDelay` (6 hours in the deploy script). Nothing is claimable until `claimableAt`; the owner Safe can `vetoResult` inside the window, which cancels the tournament and refunds everyone 100%. So the game does *finalize*, then *claim after the countdown* (`finalizeAndClaim` reverts while a window applies). Each tournament is bound to the signer at creation; a retired signer means refunds. See `docs/tournament-runbook.md`.
- Safety nets: creator can cancel before start; the signer can cancel; underfilled tournaments and tournaments with no result after the play window become refundable. Players pull their own funds (`claim`, `claimTokensOnly` / `claimCards`, `refund`, `claimJoinerBonus`); the host pulls `reclaim` / `claimHost`.
- Fee-on-transfer tokens are rejected; BzB approvals in the UI are exact-amount; card contracts are an immutable allowlist (the four Seal Forge NFT editions).
- Owner: the Seal Forge Safe `0x0ab735d83b522D57fBf333F39737a56Dd7F83B56` (v1.4.1, 2-of-2). The deploy script refuses an EOA owner unless `ALLOW_EOA_OWNER=1` (local tests only).
- Platform fee: **5 bps (0.05%)** of buy-ins, immutable (cap 500 bps), taken once at payout. Never charged on creator-guaranteed prizes; refunds are always 100%. Fee recipient defaults to the owner Safe, which pulls fees with `claimFees(token)`.
- Tournament matches give normal XP only; they never mint a VeilRewards voucher or use a daily BzB win slot.

## Develop
```
./install-deps.sh          # clones pinned openzeppelin v5.1.0 + forge-std v1.9.4 into lib/ (gitignored)
export PATH=$HOME/.foundry/bin:$PATH
forge test                 # 62 tests incl. fuzz + 9 invariants in two stateful suites (balance == owed per token, with owner veto/rotation, cards and bonuses)
forge test --gas-report
```

## Deploy (NOT run by this PR)
```
# owner + fee recipient default to the Safe, fee defaults to 5 bps
RESULTS_SIGNER=0x<fresh signer> ALLOW_POLYGON_MAINNET=1 \
  forge script script/DeployTournamentEscrow.s.sol --rpc-url $POLYGON_RPC --keystore <ks> --broadcast
```
Optional env: `ESCROW_OWNER`, `FEE_RECIPIENT`, `FEE_BPS` (≤ 500), `ALLOW_EOA_OWNER=1` (local only), token/card overrides.
Then set `TOURNEY_ESCROW`, `TOURNEY_SIGNER_FILE` (or `TOURNEY_SIGNER_KEY`) on the game server. See the PR description.

## Local end-to-end
`e2e/local-fork-e2e.mjs` drives the whole flow against an anvil Polygon fork (refuses non-localhost RPC/API; uses throwaway keys from a 0600 file). Steps: `setup` (create + join three paid tournaments, L-2 dust refusal), `play` (seat tokens, bracket, byes, signed results), `finalize` (claims revert `ResultPending`), `veto` (a forged result, the monitor alert, Safe veto by impersonation, 100% refunds), `rotate` (Safe rotates the signer, refunds), `warp` (`evm_increaseTime` past the window), `claim` (prize, tokens-only, bonus, fee). The in-game UI can be used instead of the scripted calls.
