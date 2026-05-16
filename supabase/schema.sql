-- Supabase schema for DispatchAI

create extension if not exists "pgcrypto";

create table profiles (
  id uuid primary key,
  full_name text,
  role text not null default 'dispatcher',
  team text,
  metadata jsonb,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create table incidents (
  id uuid primary key default gen_random_uuid(),
  incident_number text not null unique,
  status text not null default 'ACTIVE',
  call_start timestamptz,
  call_end timestamptz,
  emergency_type text,
  sub_type text,
  severity text,
  location text,
  caller_description text,
  persons_involved int,
  units_dispatched jsonb,
  pii_redacted boolean not null default true,
  created_by uuid references profiles(id),
  report jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table incident_events (
  id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references incidents(id) on delete cascade,
  timestamp timestamptz not null default now(),
  source text,
  event_type text,
  message text,
  details jsonb,
  user_id uuid references profiles(id)
);

create table transcripts (
  id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references incidents(id) on delete cascade,
  timestamp timestamptz not null default now(),
  speaker text,
  text text,
  confidence numeric,
  metadata jsonb
);

create table audit_logs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  level text not null default 'INFO',
  category text,
  message text,
  user_id uuid references profiles(id),
  context jsonb
);
