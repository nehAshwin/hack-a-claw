-- Migration: create workflow_runs table and seed entry
create table if not exists workflow_runs (
  id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references incidents(id),
  profile_id uuid references profiles(id),
  workflow_name text not null,
  status text not null default 'pending',
  input jsonb,
  output jsonb,
  logs jsonb,
  metadata jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz
);

insert into workflow_runs (id, incident_id, profile_id, workflow_name, status, input, output, logs, metadata, started_at, completed_at)
values (
  gen_random_uuid(),
  (select id from incidents limit 1),
  (select id from profiles limit 1),
  'incident-triage',
  'completed',
  '{"caller_description":"Seed: chest pain","location":"123 Main St","severity":"High"}',
  '{"recommendation":"Dispatch Engine 7 and Medic 12"}',
  '[{"step":"extract","message":"Parsed caller details"}]',
  '{"agent":"workflow-engine","version":"1.0"}',
  now() - interval '5 minutes',
  now() - interval '2 minutes'
)
on conflict do nothing;
