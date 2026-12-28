-- An alert's email names its place (a folder's name in the subject), so it goes only to people who see that
-- place, as my_alerts lists only those. Someone who sees one file in a locked folder, as its uploader or added to
-- it alone, no longer learns the folder's name, nor does a file moved out of it tell them where it came from.
-- alert_digest as it was otherwise.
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
    -- An alert on this timing sends what came since it took it; one that has just left it still sends what
    -- came before it left.
    select a.place_kind, a.place_id, a.changes, m.person,
           case when a.timing = p_timing then coalesce(a.timed_from, a.created_at) else a.created_at end as sends_after,
           case when a.timing = p_timing then 'infinity'::timestamptz else a.timed_from end as sends_until
    from public.alerts a
    cross join lateral (
      select a.recipient_id where a.recipient_kind = 'person'
      union select tm.user_id from public.team_members tm where a.recipient_kind = 'team' and tm.team_id = a.recipient_id
      union select gm.profile_id from public.approver_group_members gm where a.recipient_kind = 'group' and gm.group_id = a.recipient_id
    ) m (person)
    where (a.timing = p_timing or (a.previous_timing = p_timing and a.timed_from > p_until - interval '2 days'))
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
    -- A line is matched by where its file was when it was written; a move also by where it came from, which
    -- that place hears as moved away.
    select distinct on (pp.person, e.id)
           pp.person, e.id as event_id,
           case when e.action = 'moved' and not w.path @> array[r.place_id] then 'moved_away' else e.action end as action,
           private.alert_change(e.action) as change, e.file_name, e.actor, e.created_at,
           r.place_kind, r.place_id, f.client_id, f.engagement_id, e.record, e.document_id
    from public.document_events e
    join placed f on f.id = e.family_id
    cross join lateral (select coalesce(e.path, f.path) as path) w
    join recipients r on w.path @> array[r.place_id] or (e.action = 'moved' and e.from_path @> array[r.place_id])
    join people pp on pp.person = r.person
    -- Where the alert's place sits, so nobody is sent the name of a place hidden from them.
    cross join lateral (
      select d.team_id, d.path, d.lock_root from public.document_folders d where r.place_kind = 'folder' and d.id = r.place_id
      union all
      select en.team_id, array[en.client_id, en.id], en.lock_root from public.engagements en where r.place_kind = 'engagement' and en.id = r.place_id
      union all
      select cl.team_id, array[cl.id], case when cl.restricted then cl.id end from public.clients cl where r.place_kind = 'client' and cl.id = r.place_id
    ) pl (team_id, path, lock_root)
    where e.created_at <= p_until
      and e.created_at > p_until - interval '2 days'
      and e.created_at > greatest(pp.sent, r.sends_after)
      and e.created_at <= r.sends_until
      and e.actor is distinct from pp.person
      and private.alert_change(e.action) = any (r.changes)
      and pp.reads > 0
      and private.sees(pp.c, f.team_id, f.path, f.lock_root, f.uploaded_by)
      and private.sees(pp.c, pl.team_id, pl.path, pl.lock_root, null)
      and (pp.reads >= 2 or f.uploaded_by = pp.person or f.path && ((pp.c).added_ids || (pp.c).shared_ids))
    order by pp.person, e.id,
             coalesce(array_position(w.path, r.place_id), array_position(e.from_path, r.place_id)) desc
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
