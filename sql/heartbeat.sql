-- Volt — scheduler heartbeat.
-- Run once in Supabase → SQL Editor. Safe to re-run.
--
-- api/_routes/drain.js stamps the row named 'drain' on every scheduler tick, and /api/queuehealth
-- reads it so Health and Schedule can say "last ran 3 min ago". Without it a scheduler that had
-- stopped and a healthy one with nothing due looked identical. One row per clock, never more.

create table if not exists public.volt_heartbeat (
  name    text primary key,
  at      timestamptz not null default now(),
  detail  jsonb not null default '{}'::jsonb
);

-- Server-only: only the service key (the API) reads or writes it. No policies = no browser access.
alter table public.volt_heartbeat enable row level security;
