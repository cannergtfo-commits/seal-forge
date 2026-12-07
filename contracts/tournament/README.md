# TournamentEscrow

New, standalone escrow for Seal Forge tournaments. It does **not** touch VeilRewards, SealGift, BzB or the card contracts; it only *holds* BzB / POL / ERC-1155 cards that players and hosts send it.

**This contract holds player funds. Get an independent security review before any mainnet deploy.**

## Trust model
- Non-upgradeable. No admin withdrawal. The owner can only (a) rotate the results signer (old signer retired permanently) and (b) pause *creation* of new tournaments. `renounceOwnership` reverts.
- A dedicated results signer (EIP-712 `Result(uint256 tournamentId,address[] winners)`) is trusted to report the correct winners. A compromised signer can mis-award prizes of open tournaments inside their play window, so use a fresh key (not the keeper) and rotate on any doubt. It can never withdraw to itself unless it is also an entrant.
- Safety nets: creator can cancel before start; the signer can cancel; underfilled tournaments and tournaments with no result after the play window become refundable. Players pull their own funds (`claim`, `refund`, `claimJoinerBonus`); the host pulls `reclaim` / `claimHost`.
- Fee-on-transfer tokens are rejected; BzB approvals in the UI are exact-amount; card contracts are an immutable allowlist (the four Seal Forge NFT editions).
- Platform fee is fixed at construction (0 by default, max 5%).

## Develop
```
./install-deps.sh          # clones pinned openzeppelin v5.1.0 + forge-std v1.9.4 into lib/ (gitignored)
export PATH=$HOME/.foundry/bin:$PATH
forge test                 # 31 tests incl. fuzz
forge test --gas-report
```

## Deploy (NOT run by this PR)
```
RESULTS_SIGNER=0x<fresh signer> ESCROW_OWNER=0x<safe> ALLOW_POLYGON_MAINNET=1 \
  forge script script/DeployTournamentEscrow.s.sol --rpc-url $POLYGON_RPC --keystore <ks> --broadcast
```
Then set `TOURNEY_ESCROW`, `TOURNEY_SIGNER_FILE` (or `TOURNEY_SIGNER_KEY`) on the game server. See the PR description.

## Local end-to-end
`e2e/local-fork-e2e.mjs` drives the whole flow against an anvil Polygon fork (refuses non-localhost RPCs). Steps `setup` (create+join five tournaments, cancel, refund) and `play` (bracket, byes, signed results); claims are then exercised through the in-game UI. See the file header.
