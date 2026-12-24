-- What the December 2026 code review found in the database.

-- ---------------------------------------------------------------- disabling someone ends what they had open

-- A disabled person was refused everywhere, but their sessions and connected assistants were only asleep:
-- enabled again within 14 days, a stolen one woke up too. This ends both for good.
create or replace function public.end_person_access(p_user uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.assistant_approvals set revoked_at = now() where user_id = p_user and revoked_at is null;
  update auth.oauth_consents set revoked_at = now() where user_id = p_user and revoked_at is null;
  -- Their refresh tokens go with the sessions.
  delete from auth.sessions where user_id = p_user;
end;
$$;
revoke execute on function public.end_person_access(uuid) from public, anon, authenticated;
grant execute on function public.end_person_access(uuid) to service_role;

-- As before, and whoever is disabled has their sessions and assistants ended.
create or replace function public.disable_expired_users()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  keep uuid;
  v_id uuid;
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

  for v_id in
    select p.id from public.profiles p
     where p.expires_at is not null and p.expires_at < public.app_today() and p.status <> 'disabled' and p.id is distinct from keep
  loop
    update auth.users set banned_until = 'infinity' where id = v_id;
    update public.profiles set status = 'disabled' where id = v_id;
    perform public.end_person_access(v_id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------- assistants past their 14 days

-- The session gate refuses an assistant at 14 days, before the function that would take it off is reached,
-- so it stayed in Settings as connected. Taken off here, with its line in the audit log.
create or replace function public.end_expired_assistants()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_ended integer := 0;
begin
  for r in
    select a.user_id, a.client_id, max(a.approved_at) as approved_at
      from public.assistant_approvals a
     where a.revoked_at is null
     group by a.user_id, a.client_id
    having max(a.approved_at) < now() - interval '14 days'
  loop
    perform public.end_assistant_connection(r.user_id, r.client_id);
    perform public.write_audit(null, 'assistant_disconnected', 'assistant', r.client_id,
      coalesce((select c.client_name from auth.oauth_clients c where c.id = r.client_id), ''),
      'Connected 14 days ago, so it has to ask again.');
    v_ended := v_ended + 1;
  end loop;
  return v_ended;
end;
$$;
revoke execute on function public.end_expired_assistants() from public, anon, authenticated;
grant execute on function public.end_expired_assistants() to service_role;
select cron.schedule('assistants-expire', '35 * * * *', $job$select public.end_expired_assistants();$job$);

-- A person's own say about assistants is saved by connection_administration, which writes it in the audit
-- log. These let it be changed straight through the API, with no line.
drop policy if exists "own row" on public.assistant_preferences;
drop policy if exists "own row insert" on public.assistant_preferences;
drop policy if exists "own row update" on public.assistant_preferences;

-- ---------------------------------------------------------------- boards of a client or engagement deleted for good

-- A board tied to a client is hidden from people who can't see the client. When the client went, the board
-- was left tied to nothing and everyone on its list saw it. Now it is archived and its list emptied, so only
-- the team's admins have it.
create or replace function public.close_boards_of_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  select array_agg(b.id) into v_ids from public.boards b
   where case when tg_table_name = 'clients' then b.client_id = old.id else b.engagement_id = old.id end;
  if v_ids is not null then
    delete from public.board_access where board_id = any(v_ids);
    -- Untied here, not left to the foreign keys: a client takes its engagements with it, and a board changed
    -- twice in one delete would be checked against a client already gone.
    update public.boards
       set archived_at = coalesce(archived_at, now()), updated_at = now(),
           client_id = case when tg_table_name = 'clients' then null else client_id end,
           engagement_id = null
     where id = any(v_ids);
  end if;
  return old;
end;
$$;
revoke execute on function public.close_boards_of_deleted() from public, anon, authenticated;
create trigger close_boards before delete on public.clients for each row execute function public.close_boards_of_deleted();
create trigger close_boards before delete on public.engagements for each row execute function public.close_boards_of_deleted();

-- ---------------------------------------------------------------- check-outs in the log of changes

-- A check-out had no line, so every Docket read all its opened folders again after each one. Now it is a
-- change to the file, on the folder the file is in.
create or replace function public.log_checkout_sync()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.sync_log (team_id, kind, item_id, action, parent_id, name)
  select f.team_id, 'file', f.id, 'changed', coalesce(f.folder_id, f.engagement_id, f.client_id), f.file_name
    from public.files f
   where f.id = case when tg_op = 'DELETE' then old.family_id else new.family_id end;
  return null;
end;
$$;
revoke execute on function public.log_checkout_sync() from public, anon, authenticated;
create trigger log_sync after insert or delete or update of "by" on public.document_checkouts
  for each row execute function public.log_checkout_sync();

-- ---------------------------------------------------------------- who can already edit

-- Which of these people can edit an item now (before their access role caps it), so nobody but its admins
-- gives one of them Can view, which would take the editing away.
create or replace function public.who_can_edit(p_kind text, p_id uuid, p_users uuid[])
returns table (user_id uuid)
language sql
stable
set search_path = ''
as $$
  with it as (
    select c.team_id, array[c.id] as path, case when c.restricted then c.id end as lock_root, null::uuid as uploader
      from public.clients c where p_kind = 'client' and c.id = p_id
    union all
    select e.team_id, array[e.client_id, e.id], e.lock_root, null from public.engagements e where p_kind = 'engagement' and e.id = p_id
    union all
    select d.team_id, d.path, d.lock_root, null from public.document_folders d where p_kind = 'folder' and d.id = p_id
    union all
    select f.team_id, f.path, f.lock_root, f.uploaded_by from public.files f where p_kind = 'file' and f.id = p_id
  )
  select u.id
    from it, unnest(p_users) as u (id)
   cross join lateral private.access_context(u.id) c
   where private.can_edit(c, it.team_id, it.path, it.lock_root, it.uploader)
$$;
revoke execute on function public.who_can_edit(text, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.who_can_edit(text, uuid, uuid[]) to service_role;

-- As before, each place above with its id, so the function can leave out one the caller doesn't see, and
-- each kind of place by its own column, so an index serves it.
create or replace function public.document_access_above(p_kind text, p_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with it as (
    select array[c.id] as path, case when c.restricted then c.id end as lock_root from public.clients c where p_kind = 'client' and c.id = p_id
    union all
    select array[e.client_id, e.id], e.lock_root from public.engagements e where p_kind = 'engagement' and e.id = p_id
    union all
    select d.path, d.lock_root from public.document_folders d where p_kind = 'folder' and d.id = p_id
    union all
    select f.path, f.lock_root from public.files f where p_kind = 'file' and f.id = p_id
  ),
  place as (
    select u.id, u.n,
           case when c.id is not null then 'client' when e.id is not null then 'engagement' else 'folder' end as kind,
           coalesce(c.name, e.name, d.name)::text as name
      from it, unnest(it.path) with ordinality u (id, n)
      left join public.clients c on c.id = u.id
      left join public.engagements e on e.id = u.id
      left join public.document_folders d on d.id = u.id
     where u.id <> p_id
  )
  select jsonb_build_object(
    'hiddenBy', (select jsonb_build_object('kind', p.kind, 'id', p.id, 'name', p.name) from it, place p where p.id = it.lock_root),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('profile_id', a.profile_id, 'team_id', a.team_id, 'can_edit', a.can_edit, 'expires_at', a.expires_at,
                                          'from_kind', p.kind, 'from_id', p.id, 'from_name', p.name) order by p.n, a.created_at)
        from it, place p
       cross join lateral (
         select x.* from public.document_access x where p.kind = 'client' and x.client_id = p.id
         union all
         select x.* from public.document_access x where p.kind = 'engagement' and x.engagement_id = p.id
         union all
         select x.* from public.document_access x where p.kind = 'folder' and x.folder_id = p.id) a
       where (a.expires_at is null or a.expires_at > now())
         and (it.lock_root is null or p.n >= array_position(it.path, it.lock_root))), '[]'::jsonb))
    from it
$$;

-- ---------------------------------------------------------------- last sign-ins, for the people asked about

-- Two screens read every login there is to show a few people's last sign-in.
create or replace function public.sign_ins_of(p_users uuid[])
returns table (user_id uuid, last_sign_in_at timestamptz, confirmed boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select u.id, u.last_sign_in_at, u.email_confirmed_at is not null from auth.users u where u.id = any(p_users)
$$;
revoke execute on function public.sign_ins_of(uuid[]) from public, anon, authenticated;
grant execute on function public.sign_ins_of(uuid[]) to service_role;

-- ---------------------------------------------------------------- rights nobody uses

-- Supabase gives everyone every right on a new table and leaves row level security to refuse them. Docket
-- goes through its functions, so the rights are taken away as well: a signed-out visitor has none, and a
-- signed-in one may only read what a policy lets them.
revoke all on all tables in schema public from anon;
revoke insert, update, delete, truncate, references, trigger on all tables in schema public from authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- ---------------------------------------------------------------- crash reports are trimmed

create or replace function public.trim_history(p_limit integer default 5000)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  months integer;
  batch integer := greatest(1, least(coalesce(p_limit, 5000), 20000));
  opened integer := 0;
  synced integer;
  buckets integer;
  grants integer;
  gone_files integer;
  old_jobs integer;
  crashes integer;
begin
  select o.opened_events_keep_months into months from public.organisations o order by o.created_at limit 1;
  if months is not null then
    with gone as (
      delete from public.document_events e
       where e.id in (select x.id from public.document_events x
                       where x.action = 'opened' and x.created_at < now() - make_interval(months => months)
                       limit batch)
      returning 1)
    select count(*) into opened from gone;
  end if;
  with gone as (
    delete from public.sync_log s
     where s.id in (select x.id from public.sync_log x where x.at < now() - interval '90 days' limit batch)
    returning 1)
  select count(*) into synced from gone;
  with gone as (
    delete from public.rate_limit_buckets b where b.updated_at < now() - interval '1 day' returning 1)
  select count(*) into buckets from gone;
  with gone as (
    delete from public.upload_grants g where g.at < now() - interval '1 day' returning 1)
  select count(*) into grants from gone;
  with gone as (
    delete from public.deleted_files d where d.at < now() - interval '7 days' returning 1)
  select count(*) into gone_files from gone;
  with gone as (
    delete from public.jobs j
     where j.state in ('done', 'failed', 'cancelled') and coalesce(j.finished_at, j.updated_at) < now() - interval '30 days'
    returning 1)
  select count(*) into old_jobs from gone;
  with gone as (
    delete from public.crash_reports c
     where c.id in (select x.id from public.crash_reports x where x."at" < now() - interval '90 days' limit batch)
    returning 1)
  select count(*) into crashes from gone;
  return jsonb_build_object('opened', opened, 'syncLog', synced, 'rateLimits', buckets,
                            'uploadGrants', grants, 'deletedFiles', gone_files, 'jobs', old_jobs, 'crashes', crashes);
end;
$$;
