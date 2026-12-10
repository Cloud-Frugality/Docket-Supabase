-- A token is good until it expires, even after its owner signs out: the functions only checked its
-- signature. They now also ask whether the session it belongs to is still there, in the same trip that
-- already asked whether the profile is active. A session also stops counting 14 days after it was
-- signed in to, which is as long as the Windows app keeps one; until now only the app checked that.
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
         and s.created_at > now() - interval '14 days'));
$$;
revoke execute on function public.caller_gate(uuid, uuid) from public, anon, authenticated;
grant execute on function public.caller_gate(uuid, uuid) to service_role;

-- private.access_context gave back the teams, shares and additions of whoever's id it was handed, and
-- signed-in people may run it (the row rules call it). It was safe only because the private schema is
-- not offered through the API. Now a signed-in caller only ever gets their own, whatever id is given;
-- the functions, which come as the service role, still ask for anyone's.
create or replace function private.access_context(p_user uuid)
returns private.access_context
language sql
stable
security definer
cost 100000
set search_path = ''
as $$
  with who as (
    select case when coalesce((select auth.jwt() ->> 'role'), '') in ('authenticated', 'anon') then (select auth.uid()) else p_user end as id
  )
  select who.id,
         coalesce((select pr.status = 'active' from public.profiles pr where pr.id = who.id), false),
         coalesce((select l.write_level >= 2 from public.caller_permission_levels(who.id, 'Users & Access Roles') l), false),
         array(select m.team_id from public.team_members m where m.user_id = who.id),
         array(select m.team_id from public.team_members m where m.user_id = who.id and m.role = 'team_admin'),
         array(select coalesce(a.client_id, a.engagement_id, a.folder_id, a.family_id) from public.document_access a where a.profile_id = who.id order by a.id),
         array(select a.can_edit from public.document_access a where a.profile_id = who.id order by a.id),
         array(select coalesce(s.client_id, s.engagement_id, s.folder_id, s.family_id) from public.document_shares s
                where (s.profile_id = who.id
                       or (s.team_id in (select m.team_id from public.team_members m where m.user_id = who.id)
                           and s.shared_by is distinct from who.id))
                  and (s.expires_at is null or s.expires_at > now()))
    from who
$$;
