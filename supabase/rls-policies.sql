-- Row-level security policies for DispatchAI

alter table profiles enable row level security;
alter table incidents enable row level security;
alter table incident_events enable row level security;
alter table transcripts enable row level security;
alter table audit_logs enable row level security;

create function has_role(role_name text) returns boolean stable sql
as $$
  select exists (
    select 1 from profiles
    where id = auth.uid() and role = role_name
  );
$$;

create policy "Profiles: allow authenticated user to insert own profile" on profiles
  for insert with check (auth.uid() = id);

create policy "Profiles: allow authenticated user to select own profile" on profiles
  for select using (auth.uid() = id);

create policy "Profiles: allow authenticated user to update own profile" on profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);

create policy "Incidents: allow authenticated user to insert own incidents" on incidents
  for insert with check (created_by = auth.uid());

create policy "Incidents: allow owner and supervisors to select incidents" on incidents
  for select using (
    created_by = auth.uid() or has_role('supervisor') or has_role('admin')
  );

create policy "Incidents: allow owner and supervisors to update incidents" on incidents
  for update using (
    created_by = auth.uid() or has_role('supervisor') or has_role('admin')
  ) with check (
    created_by = auth.uid() or has_role('supervisor') or has_role('admin')
  );

create policy "Incident events: allow insert by incident owner or supervisor" on incident_events
  for insert with check (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );

create policy "Incident events: allow select by incident owner or supervisor" on incident_events
  for select using (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );

create policy "Transcripts: allow insert by incident owner or supervisor" on transcripts
  for insert with check (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );

create policy "Transcripts: allow select by incident owner or supervisor" on transcripts
  for select using (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );

create policy "Audit logs: allow authenticated insertion" on audit_logs
  for insert with check (auth.uid() is not null);

create policy "Audit logs: allow users to read own audit rows" on audit_logs
  for select using (user_id = auth.uid() or has_role('admin'));

-- Workflow runs table RLS
alter table workflow_runs enable row level security;

create policy "Workflow runs: allow insert by incident owner or supervisor" on workflow_runs
  for insert with check (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );

create policy "Workflow runs: allow select by incident owner or supervisor" on workflow_runs
  for select using (
    exists (
      select 1 from incidents
      where id = incident_id and (created_by = auth.uid() or has_role('supervisor') or has_role('admin'))
    )
  );
