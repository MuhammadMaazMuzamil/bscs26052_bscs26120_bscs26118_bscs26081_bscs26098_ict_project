-- HydroGuard SCADA — Full-Stack Database Schema, RLS & Realtime
-- Run this in Supabase SQL Editor or via `supabase db push`

create extension if not exists pgcrypto;

-- 1. Authoritative SCADA basin state
create table if not exists public.basins (
  id text primary key,
  name text not null,
  water_level double precision not null default 42.0 check (water_level >= 0 and water_level <= 100),
  gate_pct double precision not null default 15.0 check (gate_pct >= 0 and gate_pct <= 100),
  pumps jsonb not null default '[false, false, false, false]'::jsonb,
  state integer not null default 1 check (state between 1 and 5),
  manual_override boolean not null default false,
  plc_online boolean not null default true,
  storm_active boolean not null default false,
  storm_tick integer not null default 0,
  inflow_rate double precision not null default 0.24,
  outflow_rate double precision not null default 0.24,
  pump_flow_rate double precision not null default 0.0,
  net_flow_rate double precision not null default 0.0,
  spill_pct double precision not null default 0.0,
  spill_rate double precision not null default 0.0,
  flood_active boolean not null default false,
  auto_alert boolean not null default false,
  alert_latched boolean not null default false,
  trip_logged boolean not null default false,
  takeover_latched boolean not null default false,
  last_processed_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

-- 2. Time-series telemetry samples
create table if not exists public.telemetry_history (
  id bigint generated always as identity primary key,
  basin_id text not null references public.basins(id) on delete cascade,
  water_level double precision not null,
  gate_pct double precision not null,
  inflow_rate double precision not null,
  outflow_rate double precision not null,
  pump_flow_rate double precision not null,
  active_pumps integer not null,
  state integer not null,
  recorded_at timestamptz not null default now()
);

create index if not exists idx_telemetry_basin_time
  on public.telemetry_history (basin_id, recorded_at desc);

-- 3. Incident & operator override audit log
create table if not exists public.audit_logs (
  id bigint generated always as identity primary key,
  basin_id text not null references public.basins(id) on delete cascade,
  log_type text not null check (log_type in ('i', 'w', 'c', 'o', 'm')),
  message text not null,
  actor_id uuid references auth.users(id) on delete set null,
  actor_email text,
  source text not null default 'backend',
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_basin_time
  on public.audit_logs (basin_id, created_at desc);

-- 4. Emergency responder & citizen contact directory
create table if not exists public.alert_contacts (
  id text primary key,
  basin_id text not null references public.basins(id) on delete cascade,
  team_name text not null default '',
  team_phone text not null default '',
  auth_name text not null default '',
  auth_phone text not null default '',
  citizen_numbers text not null default '',
  emergency_number text not null default '1122',
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

-- 5. Backend alert dispatch log & delivery status
create table if not exists public.alert_dispatches (
  id bigint generated always as identity primary key,
  basin_id text not null references public.basins(id) on delete cascade,
  audience text not null check (audience in ('team', 'auth', 'pub')),
  channel text not null check (channel in ('sms', 'whatsapp', 'webhook', 'share')),
  recipient text not null,
  message text not null,
  triggered_by text not null default 'manual',
  status text not null default 'queued' check (status in ('queued', 'sent', 'simulated', 'failed')),
  provider text not null default 'backend-dispatcher',
  provider_ref text,
  error_message text,
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_dispatches_basin_time
  on public.alert_dispatches (basin_id, created_at desc);

-- Keep updated_at current automatically
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_basins_updated_at on public.basins;
create trigger trg_basins_updated_at
  before update on public.basins
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_contacts_updated_at on public.alert_contacts;
create trigger trg_contacts_updated_at
  before update on public.alert_contacts
  for each row execute function public.touch_updated_at();

-- Row Level Security (RLS)
-- Note: Backend Edge Functions use SUPABASE_SERVICE_ROLE_KEY to process SCADA state
-- and write authoritative telemetry, audit logs, and dispatch results.
alter table public.basins enable row level security;
alter table public.telemetry_history enable row level security;
alter table public.audit_logs enable row level security;
alter table public.alert_contacts enable row level security;
alter table public.alert_dispatches enable row level security;

drop policy if exists "Authenticated operators can read basins" on public.basins;
create policy "Authenticated operators can read basins"
  on public.basins for select
  to authenticated
  using (true);

drop policy if exists "Authenticated operators can read telemetry" on public.telemetry_history;
create policy "Authenticated operators can read telemetry"
  on public.telemetry_history for select
  to authenticated
  using (true);

drop policy if exists "Authenticated operators can read audit logs" on public.audit_logs;
create policy "Authenticated operators can read audit logs"
  on public.audit_logs for select
  to authenticated
  using (true);

drop policy if exists "Authenticated operators can read contacts" on public.alert_contacts;
create policy "Authenticated operators can read contacts"
  on public.alert_contacts for select
  to authenticated
  using (true);

drop policy if exists "Authenticated operators can upsert contacts" on public.alert_contacts;
create policy "Authenticated operators can upsert contacts"
  on public.alert_contacts for insert
  to authenticated
  with check (true);

drop policy if exists "Authenticated operators can update contacts" on public.alert_contacts;
create policy "Authenticated operators can update contacts"
  on public.alert_contacts for update
  to authenticated
  using (true)
  with check (true);

drop policy if exists "Authenticated operators can read dispatches" on public.alert_dispatches;
create policy "Authenticated operators can read dispatches"
  on public.alert_dispatches for select
  to authenticated
  using (true);

-- Enable Realtime replication
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'basins'
  ) then
    alter publication supabase_realtime add table public.basins;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'audit_logs'
  ) then
    alter publication supabase_realtime add table public.audit_logs;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'alert_dispatches'
  ) then
    alter publication supabase_realtime add table public.alert_dispatches;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'alert_contacts'
  ) then
    alter publication supabase_realtime add table public.alert_contacts;
  end if;
end $$;

-- Seed default Sector-04 Storm Basin
insert into public.basins (id, name)
values ('SECTOR-04', 'Sector-04 Storm Basin')
on conflict (id) do nothing;

insert into public.alert_contacts (id, basin_id, emergency_number)
values ('SECTOR-04', 'SECTOR-04', '1122')
on conflict (id) do nothing;

insert into public.telemetry_history (basin_id, water_level, gate_pct, inflow_rate, outflow_rate, pump_flow_rate, active_pumps, state)
select 'SECTOR-04', 42.0, 15.0, 0.24, 0.24, 0.0, 0, 1
where not exists (select 1 from public.telemetry_history where basin_id = 'SECTOR-04');

insert into public.audit_logs (basin_id, log_type, message, source)
select 'SECTOR-04', 'o', 'HydroGuard SCADA backend initialized — Sector-04 at 42.0% (S1 NORMAL)', 'backend'
where not exists (select 1 from public.audit_logs where basin_id = 'SECTOR-04');
