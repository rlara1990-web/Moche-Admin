-- Discord bot heartbeat. Run once in the Supabase SQL editor (project Moche-Verde-Admin).
-- Safe to run again: it never deletes data.
-- One row, written by the bot every hour while it is connected to Discord.

create table if not exists public.bot_status (
  id            text primary key,          -- always 'discord-bot'
  last_seen_at  timestamptz not null,      -- last heartbeat (only sent while connected to Discord)
  started_at    timestamptz,               -- when the running copy started
  last_read_at  timestamptz,               -- last invoice read correctly by the AI
  last_error_at timestamptz,
  last_error    text                       -- what failed (reading, saving...), shortened
);

-- No policies on purpose: the website cannot read or write this table, only the bot
-- (service_role) and the Supabase dashboard can.
alter table public.bot_status enable row level security;
revoke all on public.bot_status from anon, authenticated;
grant select, insert, update on public.bot_status to service_role;
