-- Alerts, as SharePoint has them: someone is told by email when files are added to, changed in or removed
-- from a client, an engagement or a folder (and everything under it). An alert names a person, a team or a
-- group (approver_groups, called Groups in the app), the kinds of change, and when to send: right away
-- (gathered over a few minutes) or once a day. The alert_sender function sends them; a person only ever
-- hears about files they can see, and never about their own changes.

create table public.alerts (
  id uuid primary key default gen_random_uuid(),
  place_kind text not null check (place_kind in ('client', 'engagement', 'folder')),
  place_id uuid not null,
  -- The place's team, so its admins can manage what is on it.
  team_id uuid not null references public.teams (id) on delete cascade,
  recipient_kind text not null check (recipient_kind in ('person', 'team', 'group')),
  recipient_id uuid not null,
  changes text[] not null default array['added', 'changed', 'removed']
    check (cardinality(changes) > 0 and changes <@ array['added', 'changed', 'removed']),
  timing text not null default 'now' check (timing in ('now', 'daily')),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (place_id, recipient_kind, recipient_id)
);
create index alerts_recipient on public.alerts (recipient_kind, recipient_id);
-- Read and written by the Edge Functions only, so no policies.
alter table public.alerts enable row level security;
create trigger notify_invalidate after insert or update or delete on public.alerts
  for each statement execute function public.notify_invalidate();

-- How far each person's alerts have been sent, for each timing.
create table public.alert_cursors (
  profile_id uuid not null references public.profiles (id) on delete cascade,
  timing text not null check (timing in ('now', 'daily')),
  sent_up_to timestamptz not null,
  primary key (profile_id, timing)
);
alter table public.alert_cursors enable row level security;

-- The sender reads history by time.
create index if not exists document_events_created on public.document_events (created_at);

-- An alert goes with its place, and with the person, team or group it names.
create or replace function private.drop_alerts_on()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_argv[0] = 'place' then
    delete from public.alerts where place_id = old.id;
  else
    delete from public.alerts where recipient_kind = tg_argv[0] and recipient_id = old.id;
  end if;
  return old;
end;
$$;
create trigger drop_alerts after delete on public.clients for each row execute function private.drop_alerts_on('place');
create trigger drop_alerts after delete on public.engagements for each row execute function private.drop_alerts_on('place');
create trigger drop_alerts after delete on public.document_folders for each row execute function private.drop_alerts_on('place');
create trigger drop_alerts after delete on public.profiles for each row execute function private.drop_alerts_on('person');
create trigger drop_alerts after delete on public.teams for each row execute function private.drop_alerts_on('team');
create trigger drop_alerts after delete on public.approver_groups for each row execute function private.drop_alerts_on('group');

-- Which kind of change a line of a file's history is, for alerts: added, changed or removed. Null for what
-- alerts don't follow (opening it, its approval being asked for, holds, access, check out).
create or replace function private.alert_change(p_action text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_action in ('uploaded', 'copied', 'restored') then 'added'
    when p_action in ('version_added', 'details_changed', 'renamed', 'moved', 'approved', 'sent_back', 'checked_in') then 'changed'
    when p_action in ('removed', 'deleted', 'disposed') then 'removed'
  end;
$$;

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

-- After a person's email has gone, their alerts of that timing are sent up to p_until.
create or replace function public.alert_sent(p_people uuid[], p_timing text, p_until timestamptz)
returns void
language sql
set search_path = ''
as $$
  insert into public.alert_cursors (profile_id, timing, sent_up_to)
  select unnest(p_people), p_timing, p_until
  on conflict (profile_id, timing) do update set sent_up_to = greatest(public.alert_cursors.sent_up_to, excluded.sent_up_to);
$$;

revoke execute on function private.drop_alerts_on(), private.alert_change(text) from public, anon, authenticated;
grant execute on function private.alert_change(text) to service_role;
revoke execute on function public.alert_digest(text, timestamptz), public.alert_sent(uuid[], text, timestamptz) from public, anon, authenticated;
grant execute on function public.alert_digest(text, timestamptz), public.alert_sent(uuid[], text, timestamptz) to service_role;

-- Every five minutes the database calls alert_sender, as it calls bin_sweep each night (the same Vault
-- secrets: 'project_url' and 'cron_secret'). It sends what is waiting right away, and the daily summaries
-- once their hour has come.
select cron.schedule(
  'alert-sender',
  '*/5 * * * *',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/alert_sender',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);
