# Tournament escrow runbook

Operational guide for `TournamentEscrow` (owner: the Seal Forge Safe `0x0ab735d83b522D57fBf333F39737a56Dd7F83B56`, Safe v1.4.1) and the tournament server. Read `contracts/tournament/SECURITY-REVIEW.md` and the head of security's report (`tournament-escrow-review.md`) for the threat model.

## How a payout works

1. The server runs the bracket and signs an EIP-712 `Result(tournamentId, winners[])` with the **results signer**.
2. Anyone calls `finalize(id, winners, sig)`. This starts a review window of `resultDelay` (6 hours in the deploy script; at least 6 hours is enforced on Polygon by the deploy script, at most 7 days by the contract).
3. During the window, nothing can be claimed (`ResultPending`). After `claimableAt`, winners call `claim`, entrants call `claimJoinerBonus`, the host calls `claimHost`.
4. If the owner Safe calls `vetoResult(id)` inside the window, the tournament is cancelled and **every entrant and the host get 100% back**, with no fee.

The owner can only (a) veto a posted result inside its window, (b) rotate the results signer, (c) pause new tournaments. It cannot move the prize pool, change a result, or touch funds in any other way.

## Veto policy

Veto **only** when the on-chain result differs from what the server recorded and signed, or when there is credible evidence the signing key was misused. Never veto because a player disputes a game outcome: the veto refunds everyone and cancels the prize, so it is for integrity failures, not for rulings.

Procedure:

1. A `[tourney-monitor] ALERT … mismatch` appears (see Monitor), or someone reports it.
2. Confirm by hand: read `Finalized(id, winners)` from the chain and compare with the server record (`GET /api/veilforge/tournament?id=<id>` shows `winners`, `resultSig`, `claimableAt`).
3. If it differs, propose and execute `vetoResult(id)` from the Safe **before `claimableAt`**. The window is only 6 hours: keep a signer reachable for each Safe owner.
4. Write down the tournament id, the tx hashes, the reason and who approved it (a short entry in the ops log). The `ResultVetoed` event is the on-chain record; the monitor also stores a `vetoed` row in `veil_tournament_alerts`.
5. The server then shows the tournament as `refund` with the note `vetoed`; players press "Refund" in the game, and the host presses "Reclaim".
6. After a veto, rotate the signer (below) if the key may be compromised.

If nobody can reach the Safe before `claimableAt`, the result stands and winners can claim. This is why a monitor alert must page a human immediately.

## Signer rotation

Rotate when the results key is lost or may be leaked, or on a schedule.

1. Generate a fresh key on the server host (`TOURNEY_SIGNER_FILE`, a 0600 JSON `{"key":"0x…"}`, or `TOURNEY_SIGNER_KEY`). Never reuse a retired key; the contract refuses A→B→A.
2. From the Safe call `setResultsSigner(newAddress)`. The previous signer is **retired forever**.
3. Effects, all enforced on chain:
   - Every tournament bound to the old signer that is not yet finalized becomes refundable (`isRefundable`), and joins stop. The server shows it as `refund` with the note `signer-retired`. Its old signed result can no longer be posted.
   - Tournaments already finalized by the old signer are unaffected and can still be claimed (and vetoed inside their window).
   - New tournaments bind to the new signer at creation.
4. Restart the server with the new key. Until the server key equals `resultsSigner()`, the server advertises no paid tournaments (`GET …?config=1` returns `paid:false`) and refuses new paid creates; refunds and claims keep working. This check is cached for 60 seconds and re-read on every create.
5. Players with in-flight tournaments press "Refund"; hosts press "Reclaim".

Order of operations for a planned rotation: put the new key on the server first (paid sign-ups pause by themselves once the Safe rotates), then run `setResultsSigner`. For a suspected leak, call `vetoResult` on any suspicious pending result first, then rotate.

## Monitor

The server runs a Finalized-event monitor (`src/veil/tournament-monitor.ts`) on its 30 s scheduler. It scans `Finalized`, `ResultVetoed` and `ResultsSignerChanged`, compares each `Finalized` result to the server's signed record, and:

- logs `[tourney-monitor] ALERT …` (`mismatch`, or a result for a tournament the server has no record of) and `[tourney-monitor] note …` (vetoes, rotations) to stdout,
- stores them in `veil_tournament_alerts` (unique per escrow, tournament, kind and tx, so they are not repeated),
- POSTs `{text, content}` to `TOURNEY_ALERT_WEBHOOK` (https only; Slack and Discord compatible) when set,
- keeps a cursor in `veil_tournament_monitor` (start block: `TOURNEY_FROM_BLOCK`).

Settings: `TOURNEY_MONITOR=off` disables it, `TOURNEY_SCHEDULER=off` disables the background scheduler (sweeps and the monitor).

**Limit:** the monitor lives inside the server it watches. A stolen server also holds the signer key, and could stop the monitor. Run a second, independent watcher before real money flows: any small script or hosted log alert that reads `Finalized` events from a different RPC and compares them with `GET /api/veilforge/tournament?id=…`, and that pages a human who can reach the Safe. The 6 hour window is sized for that.

Alert response: follow the Veto policy. Healthy checks: `mismatch` should never appear in normal operation.

## Moving the Safe to 2-of-3 (or 3-of-5) with hardware keys

The Safe is 2-of-2 today. Both owners must be reachable inside the review window, which is fragile; and the owner keys should be hardware wallets.

1. Buy at least three hardware wallets (two different vendors ideally). Initialize each offline, record the seed phrases on paper stored in separate places, and never type them into a computer.
2. Connect each hardware wallet to the Safe UI on its own and verify the address on the device screen.
3. From the Safe (two current owners sign each step):
   - add the third owner while keeping the threshold at 2 (`addOwnerWithThreshold(new, 2)`),
   - if replacing a software key, swap it (`swapOwner`) one at a time, and
   - confirm owners and threshold in the Safe UI and on a block explorer.
4. Keep at least one owner reachable at all times. Put the veto procedure on the on-call sheet. Test it once on a Polygon fork (`local-fork-e2e.mjs veto` does exactly this with an impersonated Safe).
5. The deploy script checks `getThreshold() >= 2` on Polygon, so a later redeploy refuses a 1-of-N owner. For 3-of-5, add owners and raise the threshold the same way.
6. Do this **before** the first paid tournament goes live and re-check after every owner change.

## Other settings

- **Seat tokens (L-4):** the ranked queue issues HMAC seat ids bound to the signed-in wallet. Secret: `SEAT_SECRET` (at least 32 chars), or a random secret stored in the database (`veil_server_secrets`, name `seat-hmac`) so all processes share it. Rotating it invalidates open seats; players re-seat automatically.
- **Rate limits (L-5):** tournament GET 120/min per IP, POST 60/min per IP and 30/min per wallet, seat issue 30/min per IP. Limits are per process; put an edge limit in front (Cloudflare) for multi-process hosting. The client IP comes from `cf-connecting-ip`, then `x-real-ip`, then the first `x-forwarded-for` hop; only trust those headers behind a proxy that sets them.
- **Chain reads:** public GETs never trigger fresh RPC calls; the scheduler reads chain state and caches it (bound-signer state 8 s, config 60 s).
- **Host prize floor (L-2):** with "buy-ins go to the host" the guaranteed prize must be at least `buyIn × minPlayers` (enforced on chain and in the server; the UI warns).
- **Entrant reads (M-3):** the server reads entrants and seeds paid brackets from a settled block (`finalized` tag, or head − 128), and refuses to seed if the scan is incomplete.
- **Deploy:** `RESULTS_SIGNER=0x… ALLOW_POLYGON_MAINNET=1 forge script script/DeployTournamentEscrow.s.sol …` only after the external audit and the checks above. Environment for the server: `TOURNEY_ESCROW`, `TOURNEY_CHAIN_ID`, `TOURNEY_RPC`, `TOURNEY_SIGNER_FILE` or `TOURNEY_SIGNER_KEY`, `TOURNEY_FROM_BLOCK`, optional `TOURNEY_ALERT_WEBHOOK`, `SEAT_SECRET`. With none of them set, only free tournaments are offered.
