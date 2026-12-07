-- Tournament hardening after the escrow security review (L-4, L-5, L-6, monitor).

-- L-6: one DB row per on-chain tournament, per chain and escrow. Replaces the partial
-- index from 0020 (NULL chain ids stay distinct, so free tournaments are unaffected).
create unique index if not exists veil_tournaments_chain_escrow_tid on veil_tournaments (chain_id, escrow, chain_tid);
drop index if exists veil_tournaments_chain;

-- L-6: cross-process lease for a tournament's critical sections (start/seed, finish, sign,
-- confirm, join). The in-process lock still serializes within one server; this one covers
-- several server processes sharing the database. A lease expires on its own if a holder dies.
create table if not exists veil_tournament_locks (
  id text primary key,
  holder text not null,
  expires_at timestamptz not null
);

-- When the escrow lets winners claim (finalize time + the escrow's result delay); set once the
-- server sees the on-chain Finalized state. Drives the claim countdown and the veto-window watch.
alter table veil_tournaments add column if not exists claimable_at timestamptz;

-- Server-held secrets that must survive restarts and be shared by every process
-- (L-4: the HMAC key that makes queue seat ids server-issued and wallet-bound).
create table if not exists veil_server_secrets (
  name text primary key,
  value text not null,
  created_at timestamptz not null default now()
);

-- Finalized-event monitor: last scanned block per escrow, and every finding it raised.
create table if not exists veil_tournament_monitor (
  escrow text primary key,
  last_block text not null,
  updated_at timestamptz not null default now()
);
create table if not exists veil_tournament_alerts (
  id bigserial primary key,
  escrow text not null,
  chain_tid text not null,
  kind text not null,          -- mismatch | unknown | vetoed | signer-rotated
  detail text not null default '',
  block text,
  tx text,
  created_at timestamptz not null default now()
);
create unique index if not exists veil_tournament_alerts_once on veil_tournament_alerts (escrow, chain_tid, kind, coalesce(tx, ''));
