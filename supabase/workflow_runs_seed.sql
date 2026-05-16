-- Create workflow run history table and insert one sample run.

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

insert into workflow_runs (
  id,
  incident_id,
  profile_id,
  workflow_name,
  status,
  input,
  output,
  logs,
  metadata,
  started_at,
  completed_at
)
values (
  '77777777-7777-7777-7777-777777777777',
  '44444444-4444-4444-4444-444444444444',
  '11111111-1111-1111-1111-111111111111',
  'incident-triage',
  'completed',
  '{"caller_description":"Chest pain and shortness of breath","location":"123 Main St","severity":"High"}',
  '{"recommendation":"Dispatch Engine 7 and Medic 12","report_summary":"Initial triage completed."}',
  '[{"step":"extract","message":"Parsed caller details"},{"step":"plan","message":"Selected units to dispatch"}]',
  '{"agent":"workflow-engine","version":"1.0"}',
  now() - interval '5 minutes',
  now() - interval '2 minutes'
)
on conflict (id) do nothing;
