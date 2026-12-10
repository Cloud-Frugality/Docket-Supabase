-- Someone a team's or group's alert reaches may take themselves off it, without changing it for the others.
-- Their own alerts they simply remove. Gone with the alert or the person.

create table public.alert_opt_outs (
  alert_id uuid not null references public.alerts (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (alert_id, profile_id)
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.alert_opt_outs enable row level security;

-- What is waiting to be sent for one timing, up to p_until: a row for each person and each change they are
-- told about, with where the alert is and how to open the file. Only active people, only files they see
-- (their Documents read level too), never their own changes, and nothing older than two days (so a long outage doesn't send a flood).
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
  hits as (
    -- One row for each person and change, however many of their alerts it falls under; the nearest place names it.
    select distinct on (pp.person, e.id)
           pp.person, e.id as event_id, e.action, private.alert_change(e.action) as change, e.file_name, e.actor, e.created_at,
           r.place_kind, r.place_id, f.client_id, f.engagement_id, e.record, e.document_id
    from public.document_events e
    join public.files f on f.id = e.family_id
    join recipients r on r.place_id = any (f.path)
    join people pp on pp.person = r.person
    where e.created_at <= p_until
      and e.created_at > greatest(pp.sent, r.created_at, p_until - interval '2 days')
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

