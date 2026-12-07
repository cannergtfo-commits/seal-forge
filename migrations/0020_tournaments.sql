-- Player-run tournaments. Free tournaments live only here; paid ones mirror a
-- TournamentEscrow entry (chain_tid) that holds the buy-ins, pool and cards.
-- Wallets are stored lowercase.
create table if not exists veil_tournaments (
  id text primary key,
  name text not null,
  creator text not null,
  token text not null default 'free',          -- free | bzb | pol
  buy_in text not null default '0',            -- wei, decimal string
  guaranteed text not null default '0',        -- creator-funded pool, wei
  buyins_to_pool boolean not null default true,
  size integer not null,                       -- bracket size (4/8/16/32)
  size_mode text not null default 'fixed',     -- fixed | random
  min_players integer not null default 2,
  split text not null default '[10000]',       -- json bps per place
  card_prizes text not null default '[]',      -- json [{card, amount, place}]
  joiner_bonus text not null default '[]',     -- json [{card, amountEach}]
  start_at timestamptz not null,
  play_hours integer not null default 48,
  no_show_minutes integer not null default 5,
  status text not null default 'open',         -- pending | open | running | done | cancelled | refund
  note text not null default '',
  chain_id integer,
  escrow text,
  chain_tid text,
  create_tx text,
  create_block text,
  seed text,
  round1 text,                                 -- json [[a|null, b|null], ...]
  winners text,                                -- json places, champion first
  result_sig text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists veil_tournaments_status on veil_tournaments (status, start_at);
create index if not exists veil_tournaments_creator on veil_tournaments (creator, created_at);
create unique index if not exists veil_tournaments_chain on veil_tournaments (escrow, chain_tid) where chain_tid is not null;

create table if not exists veil_tournament_players (
  tournament_id text not null references veil_tournaments (id) on delete cascade,
  wallet text not null,
  name text not null default '',
  join_tx text,
  joined_at timestamptz not null default now(),
  primary key (tournament_id, wallet)
);
create unique index if not exists veil_tournament_players_tx on veil_tournament_players (join_tx) where join_tx is not null;

create table if not exists veil_tournament_matches (
  tournament_id text not null references veil_tournaments (id) on delete cascade,
  round integer not null,
  slot integer not null,
  winner text,                                 -- null until decided; '' = empty (bye vs bye)
  via text,                                    -- play | bye | forfeit | noshow | stale
  ready_at timestamptz,
  a_seen timestamptz,
  b_seen timestamptz,
  room_id text,
  live_at timestamptz,
  done_at timestamptz,
  primary key (tournament_id, round, slot)
);
create index if not exists veil_tournament_matches_room on veil_tournament_matches (room_id) where room_id is not null;
