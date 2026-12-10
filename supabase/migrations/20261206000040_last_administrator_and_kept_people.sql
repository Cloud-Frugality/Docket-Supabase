-- Two things that could leave Docket worse off than it looked.
--
-- The last administrator could be locked out by an Access Expires date: one with a date counted as the
-- one who remains, and the hourly job disabled whoever's date had passed. Now an administrator with an end
-- date is not counted as one who remains, and the job never disables the last active administrator.
--
-- Deleting someone who had worked on files rewrote those files' history as the nightly clean-up's, since a
-- history line, an uploader or a decider is set to nothing when the person goes. person_has_file_work lets
-- people_administration refuse that delete, as it already does for someone who created a client.

create or replace function public.other_active_administrators(p_exclude_user uuid, p_exclude_role uuid default null)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(distinct ua.user_id)::int
  from public.user_access_roles ua
  join public.access_roles r on r.id = ua.role_id and r.enabled
  join public.access_role_permissions p
    on p.role_id = ua.role_id
   and p.entity = 'Users & Access Roles'
   and p.write_level > 0
  -- One whose access has an end date will be disabled then, so is not counted on to remain.
  join public.profiles pr on pr.id = ua.user_id and pr.status = 'active' and pr.expires_at is null
  where (p_exclude_user is null or ua.user_id <> p_exclude_user)
    and (p_exclude_role is null or ua.role_id <> p_exclude_role)
$$;

create or replace function public.disable_expired_users()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  keep uuid;
begin
  -- With nobody else active holding Users & Access Roles write, the administrator whose date passed last
  -- stays, or nobody could restore anyone's access.
  with admins as (
    select distinct pr.id, pr.expires_at
      from public.user_access_roles ua
      join public.access_roles r on r.id = ua.role_id and r.enabled
      join public.access_role_permissions p
        on p.role_id = ua.role_id and p.entity = 'Users & Access Roles' and p.write_level > 0
      join public.profiles pr on pr.id = ua.user_id and pr.status = 'active'
  )
  select a.id into keep
    from admins a
   where not exists (select 1 from admins o where o.expires_at is null or o.expires_at >= public.app_today())
   order by a.expires_at desc, a.id
   limit 1;

  update auth.users u
    set banned_until = 'infinity'
  from public.profiles p
  where p.id = u.id
    and p.expires_at is not null
    and p.expires_at < public.app_today()
    and p.status <> 'disabled'
    and p.id is distinct from keep;

  update public.profiles
    set status = 'disabled'
  where expires_at is not null
    and expires_at < public.app_today()
    and status <> 'disabled'
    and id is distinct from keep;
end;
$$;

-- Whether anything in a file's history names this person: a line of it, a version they uploaded, sent or
-- decided, or an approval they gave.
create or replace function public.person_has_file_work(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.document_events e where e.actor = p_user)
      or exists (select 1 from public.files f where f.uploaded_by = p_user)
      or exists (select 1 from public.file_versions v
                  where v.uploaded_by = p_user or v.submitted_by = p_user or v.decided_by = p_user or v.decided_for = p_user)
      or exists (select 1 from public.document_approvals a where a.profile_id = p_user or a.approved_by = p_user)
$$;
revoke execute on function public.person_has_file_work(uuid) from public, anon, authenticated;
grant execute on function public.person_has_file_work(uuid) to service_role;
