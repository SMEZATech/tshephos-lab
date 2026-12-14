-- Volt error log (Dec 2026 audit, E1). Run once in the Supabase SQL editor.
-- Written only by the API (service key); no one reads it from the browser.
create table if not exists volt_errors (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  endpoint  text not null,
  status    int  not null,
  message   text,
  kind      text
);
create index if not exists volt_errors_at_idx on volt_errors (at desc);
alter table volt_errors enable row level security;   -- no policies: only the service key can touch it
-- Keep it small: rows older than 30 days are deleted whenever you run this line (or schedule it).
-- delete from volt_errors where at < now() - interval '30 days';
