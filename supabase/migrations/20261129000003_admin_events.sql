-- The admin history: who changed access, people, roles, teams and settings.
-- One line per change, written by the Edge Functions and never altered.
create table public.admin_events (
  id uuid primary key default gen_random_uuid(),
  -- No foreign keys: a line outlives the person and the team it names, and a
  -- cascade would be an update, which the guard refuses.
  actor uuid,
  action text not null,
  -- What was changed ('client', 'role', 'person', 'team', 'organisation' and so on), and which one.
  target_kind text not null,
  target_id uuid,
  team_id uuid,
  -- Ids, names and old and new values. Never a secret.
  detail jsonb,
  at timestamptz not null default now()
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.admin_events enable row level security;
create index admin_events_at on public.admin_events (at desc);
create index admin_events_target on public.admin_events (target_kind, target_id);

-- The history is permanent: a line is added and never changed or taken away.
create or replace function public.admin_events_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'The admin history cannot be changed.';
end;
$$;
revoke execute on function public.admin_events_guard() from public, anon, authenticated;

create trigger admin_events_guard before update or delete on public.admin_events
  for each row execute function public.admin_events_guard();
