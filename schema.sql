create table if not exists wa_sessions (
  id text primary key,                -- numarul de telefon (doar cifre)
  token_hash text not null,
  status text not null default 'pairing',  -- pairing | open | logged_out
  created_at timestamptz not null default now()
);

create table if not exists wa_auth (
  session_id text not null references wa_sessions(id) on delete cascade,
  key text not null,
  value jsonb not null,
  primary key (session_id, key)
);

create table if not exists bans (
  id uuid primary key default gen_random_uuid(),
  session_id text not null references wa_sessions(id) on delete cascade,
  group_id text not null,
  group_name text,
  user_jid text not null,
  user_name text,
  minutes int not null,
  unban_at timestamptz not null,
  status text not null default 'active',   -- active | done | failed
  created_at timestamptz not null default now()
);
create index if not exists bans_due_idx on bans (status, unban_at);

-- RLS activat, fara politici: doar cheia secreta (backend) are acces.
alter table wa_sessions enable row level security;
alter table wa_auth enable row level security;
alter table bans enable row level security;
