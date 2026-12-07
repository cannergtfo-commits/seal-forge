# TournamentEscrow

New, standalone escrow for Seal Forge tournaments. It does **not** touch VeilRewards, SealGift, BzB or the card contracts; it only *holds* BzB / POL / ERC-1155 cards that players and hosts send it.

**This contract holds player funds.** An internal review is in [`SECURITY-REVIEW.md`](SECURITY-REVIEW.md); an independent external audit is still recommended before any mainnet deploy.

## Trust model
- Non-upgradeable. No admin withdrawal. The owner can only (a) rotate the results signer (old signer retired permanently) and (b) pause *creation* of new tournaments. `renounceOwnership` reverts.
- A dedicated results signer (EIP-712 `Result(uint256 tournamentId,address[] winners)`) is trusted to report the correct winners. A compromised signer can mis-award prizes of open tournaments inside their play window, so use a fresh key (not the keeper) and rotate on any doubt. It can never withdraw to itself unless it is also an entrant.
- Safety nets: creator can cancel before start; the signer can cancel; underfilled tournaments and tournaments with no result after the play window become refundable. Players pull their own funds (`claim`, `refund`, `claimJoinerBonus`); the host pulls `reclaim` / `claimHost`.
- Fee-on-transfer tokens are rejected; BzB approvals in the UI are exact-amount; card contracts are an immutable allowlist (the four Seal Forge NFT editions).
- Owner: the Seal Forge Safe `0x0ab735d83b522D57fBf333F39737a56Dd7F83B56` (v1.4.1, 2-of-2). The deploy script refuses an EOA owner unless `ALLOW_EOA_OWNER=1` (local tests only).
- Platform fee: **5 bps (0.05%)** of buy-ins, immutable (cap 500 bps), taken once at payout. Never charged on creator-guaranteed prizes; refunds are always 100%. Fee recipient defaults to the owner Safe, which pulls fees with `claimFees(token)`.
- Tournament matches give normal XP only; they never mint a VeilRewards voucher or use a daily BzB win slot.

## Develop
```
./install-deps.sh          # clones pinned openzeppelin v5.1.0 + forge-std v1.9.4 into lib/ (gitignored)
export PATH=$HOME/.foundry/bin:$PATH
forge test                 # 46 tests incl. fuzz + 3 invariants (balance == owed per token)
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
`e2e/local-fork-e2e.mjs` drives the whole flow against an anvil Polygon fork (refuses non-localhost RPCs). Steps `setup` (create+join five tournaments, cancel, refund) and `play` (bracket, byes, signed results); claims are then exercised through the in-game UI. See the file header.
