-- Docket can switch an organisation off, through its directory (a subscription that has ended, say). While it is,
-- nobody can use any function, assistants included, and nothing is deleted: switching it on again is all it takes.
-- Set only by Docket over the Management API; no function writes it.
alter table public.organisations add column suspended_at timestamptz;

-- The one check every request makes now also says whether the organisation is switched off.
create or replace function public.caller_gate(p_user uuid, p_session uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'status', (select p.status from public.profiles p where p.id = p_user),
    'session', p_session is not null and exists (
      select 1 from auth.sessions s
       where s.id = p_session and s.user_id = p_user and (s.not_after is null or s.not_after > now())
         and s.created_at > now() - interval '14 days'),
    'suspended', exists (select 1 from public.organisations o where o.suspended_at is not null));
$$;
revoke execute on function public.caller_gate(uuid, uuid) from public, anon, authenticated;
grant execute on function public.caller_gate(uuid, uuid) to service_role;
