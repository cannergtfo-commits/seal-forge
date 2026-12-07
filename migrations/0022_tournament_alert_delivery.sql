-- Durable webhook delivery for monitor alerts (R2-L3): an alert is retried with backoff until it is delivered.
alter table veil_tournament_alerts add column if not exists notified_at timestamptz;
alter table veil_tournament_alerts add column if not exists webhook_attempts integer not null default 0;
alter table veil_tournament_alerts add column if not exists next_attempt_at timestamptz not null default now();
alter table veil_tournament_alerts add column if not exists last_error text;
