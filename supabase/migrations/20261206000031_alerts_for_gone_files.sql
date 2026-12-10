-- Alerts for files that have gone, and a digest that reads only the last two days.
--
-- A file deleted for good or disposed of has no row left by the time alert_sender runs, so nobody was told.
-- Where it sat and who could see it are now kept for a week when its row goes (deleted_files; trim_history
-- clears it), and the digest reads them for a history line whose file is gone.
--
-- The digest's only lower bound on time depended on the rows it was joined to, so every run read the whole
-- history. It now has a plain two-day bound, which the index by time serves.

create table public.deleted_files (
  id uuid primary key,
  team_id uuid not null,
  client_id uuid,
  engagement_id uuid,
  path uuid[] not null,
  lock_root uuid,
  uploaded_by uuid,
  at timestamptz not null default now()
);
-- Read by alert_digest only, so no policies.
alter table public.deleted_files enable row level security;
create index deleted_files_at on public.deleted_files (at);

create or replace function private.keep_deleted_file()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.deleted_files (id, team_id, client_id, engagement_id, path, lock_root, uploaded_by)
  values (old.id, old.team_id, old.client_id, old.engagement_id, old.path, old.lock_root, old.uploaded_by)
  on conflict (id) do nothing;
  return null;
end;
$$;
revoke execute on function private.keep_deleted_file() from public, anon, authenticated;
create trigger keep_deleted_file after delete on public.files
  for each row execute function private.keep_deleted_file();

create or replace function public.alert_digest(p_timing text, p_until timestamptz)
returns table (
  person uuid, email text, person_name text,
  event_id uuid, action text, change text, file_name text, actor_name text, happened_at timestamptz,
  place_kind text, place_id uuid, place_name text, client_name text, record text, record_id uuid, document_id uuid
)
language sql
stable
set search_path = ''
as $$
  with recipients as (
    select a.place_kind, a.place_id, a.changes, a.created_at, m.person
    from public.alerts a
    cross join lateral (
      select a.recipient_id where a.recipient_kind = 'person'
      union select tm.user_id from public.team_members tm where a.recipient_kind = 'team' and tm.team_id = a.recipient_id
      union select gm.profile_id from public.approver_group_members gm where a.recipient_kind = 'group' and gm.group_id = a.recipient_id
    ) m (person)
    where a.timing = p_timing
      -- Someone who took themselves off a team's or group's alert isn't sent it.
      and not exists (select 1 from public.alert_opt_outs o where o.alert_id = a.id and o.profile_id = m.person)
  ),
  people as (
    -- Their Documents read level: All sees what their teams and additions show them; Own only the files they
    -- started or are added to or shared, as the lists; none, nothing.
    select r.person, private.access_context(r.person) as c, coalesce(ac.sent_up_to, '-infinity'::timestamptz) as sent,
           coalesce((select l.read_level from public.caller_permission_levels(r.person, 'Documents') l), 0) as reads
    from (select distinct person from recipients) r
    left join public.alert_cursors ac on ac.profile_id = r.person and ac.timing = p_timing
  ),
  -- Where each file sits, or sat when it was deleted.
  placed as (
    select x.id, x.team_id, x.client_id, x.engagement_id, x.path, x.lock_root, x.uploaded_by from public.files x
    union all
    select g.id, g.team_id, g.client_id, g.engagement_id, g.path, g.lock_root, g.uploaded_by from public.deleted_files g
  ),
  hits as (
    -- One row for each person and change, however many of their alerts it falls under; the nearest place names it.
    select distinct on (pp.person, e.id)
           pp.person, e.id as event_id, e.action, private.alert_change(e.action) as change, e.file_name, e.actor, e.created_at,
           r.place_kind, r.place_id, f.client_id, f.engagement_id, e.record, e.document_id
    from public.document_events e
    join placed f on f.id = e.family_id
    join recipients r on f.path @> array[r.place_id]
    join people pp on pp.person = r.person
    where e.created_at <= p_until
      and e.created_at > p_until - interval '2 days'
      and e.created_at > greatest(pp.sent, r.created_at)
      and e.actor is distinct from pp.person
      and private.alert_change(e.action) = any (r.changes)
      and pp.reads > 0
      and private.sees(pp.c, f.team_id, f.path, f.lock_root, f.uploaded_by)
      and (pp.reads >= 2 or f.uploaded_by = pp.person or f.path && ((pp.c).added_ids || (pp.c).shared_ids))
    order by pp.person, e.id, array_position(f.path, r.place_id) desc
  )
  select h.person, p.email, p.full_name,
         h.event_id, h.action, h.change, h.file_name, coalesce(ap.full_name, 'Docket'), h.created_at,
         h.place_kind, h.place_id,
         coalesce((select d.name from public.document_folders d where d.id = h.place_id),
                  (select en.name from public.engagements en where en.id = h.place_id),
                  (select cl.name from public.clients cl where cl.id = h.place_id), ''),
         coalesce((select cl.name from public.clients cl where cl.id = h.client_id), ''),
         h.record, coalesce(h.engagement_id, h.client_id), h.document_id
  from hits h
  join public.profiles p on p.id = h.person and p.status = 'active'
  left join public.profiles ap on ap.id = h.actor
  order by h.person, h.created_at;
$$;
revoke execute on function public.alert_digest(text, timestamptz) from public, anon, authenticated;
grant execute on function public.alert_digest(text, timestamptz) to service_role;
