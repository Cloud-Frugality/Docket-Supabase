-- The dashboard's numbers, counted in one go. Who may read them is checked by audit_administration before it
-- calls this, as for the audit log: an auditor everything (p_team null), a team's admins their team.
-- The days are whole days in p_zone, today included. Files in the Recycle Bin are left out of what is held;
-- what happened in the period is read from the audit log, so a file since deleted still counts as uploaded.
create or replace function public.dashboard_summary(p_team uuid, p_days integer, p_zone text)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with span as (
    select greatest(1, least(coalesce(p_days, 30), 366)) as days, (now() at time zone p_zone)::date as today
  ), edge as (
    select days, today,
           (today - (days - 1))::timestamp at time zone p_zone as since,
           (today - (2 * days - 1))::timestamp at time zone p_zone as before,
           case when days <= 31 then 'day' when days <= 92 then 'week' else 'month' end as step
      from span
  ), live as (
    select f.* from public.files f where f.archived_at is null and (p_team is null or f.team_id = p_team)
  ), log as (
    select a.* from public.audit_log a, edge
     where a.at >= edge.since and (p_team is null or a.team_id = p_team)
  ), earlier as (
    select a.* from public.audit_log a, edge
     where a.at >= edge.before and a.at < edge.since and (p_team is null or a.team_id = p_team)
  ), buckets as (
    select generate_series(date_trunc(edge.step, (edge.today - (edge.days - 1))::timestamp), edge.today::timestamp, ('1 ' || edge.step)::interval) as b
      from edge
  ), added as (
    select date_trunc(edge.step, l.at at time zone p_zone) as b,
           count(*) filter (where l.action = 'uploaded') as uploaded,
           count(*) filter (where l.action = 'version_added') as versions
      from log l, edge
     where l.target_kind = 'file' and l.action in ('uploaded', 'version_added')
     group by 1
  ), people as (
    select l.actor,
           coalesce(private.person_name(l.actor), max(l.actor_name), 'Unknown') as name,
           count(*) as actions,
           count(*) filter (where l.action in ('uploaded', 'version_added')) as added,
           count(*) filter (where l.action in ('opened', 'viewed')) as opened
      from log l
     where l.actor is not null
     group by l.actor
     order by 3 desc, 2
     limit 10
  ), actions as (
    select l.action, count(*) as n from log l group by 1 order by 2 desc, 1 limit 10
  ), types as (
    select coalesce(lower(substring(f.file_name from '\.([^.]+)$')), '') as ending, count(*) as files, coalesce(sum(f.size_bytes), 0) as bytes
      from live f group by 1 order by 2 desc, 1 limit 40
  ), categories as (
    select coalesce(c.name, 'No Category') as name, count(*) as files
      from live f left join public.document_categories c on c.id = f.category_id
     group by 1 order by 2 desc, 1 limit 8
  ), clients as (
    select c.id, c.name, count(*) as files, coalesce(sum(f.size_bytes), 0) as bytes
      from live f join public.clients c on c.id = f.client_id
     group by c.id, c.name order by 3 desc, 2 limit 8
  ), opened as (
    select l.target_id, (array_agg(l.target_name order by l.at desc))[1] as name, count(*) as times, count(distinct l.actor) as people
      from log l
     where l.target_kind = 'file' and l.action in ('opened', 'viewed') and l.target_id is not null
     group by l.target_id order by 3 desc, 2 limit 8
  ), decided as (
    select count(*) as n, avg(extract(epoch from (v.decided_at - v.submitted_at)) / 3600.0) as hours
      from public.file_versions v join public.files f on f.id = v.file_id, edge
     where v.decided_at >= edge.since and v.submitted_at is not null and (p_team is null or f.team_id = p_team)
  )
  select jsonb_build_object(
    'days', (select days from edge),
    'step', (select step from edge),
    'totals', jsonb_build_object(
      'files', (select count(*) from live),
      'bytes', (select coalesce(sum(v.size_bytes), 0) from public.file_versions v join live f on f.id = v.file_id),
      'versions', (select coalesce(sum(version_count), 0) from live),
      'clients', (select count(*) from public.clients c where c.archived_at is null and (p_team is null or c.team_id = p_team)),
      'engagements', (select count(*) from public.engagements e where e.archived_at is null and (p_team is null or e.team_id = p_team)),
      'waiting', (select count(*) from live where approval_state = 'pending'),
      'oldestWaitingAt', (select min(v.submitted_at) from live f join public.file_versions v on v.id = f.latest_version_id where f.approval_state = 'pending'),
      'onHold', (select count(*) from live where on_hold),
      'inBin', (select count(*) from public.files f where f.archived_at is not null and (p_team is null or f.team_id = p_team))),
    'period', jsonb_build_object(
      'uploaded', (select count(*) from log where target_kind = 'file' and action = 'uploaded'),
      'versions', (select count(*) from log where target_kind = 'file' and action = 'version_added'),
      'opened', (select count(*) from log where target_kind = 'file' and action in ('opened', 'viewed')),
      'actions', (select count(*) from log),
      'people', (select count(distinct actor) from log),
      'decided', (select n from decided),
      'decisionHours', (select round(hours::numeric, 1) from decided)),
    'before', jsonb_build_object(
      'uploaded', (select count(*) from earlier where target_kind = 'file' and action = 'uploaded'),
      'versions', (select count(*) from earlier where target_kind = 'file' and action = 'version_added'),
      'opened', (select count(*) from earlier where target_kind = 'file' and action in ('opened', 'viewed')),
      'actions', (select count(*) from earlier),
      'people', (select count(distinct actor) from earlier)),
    'added', (select coalesce(jsonb_agg(jsonb_build_object('from', to_char(k.b, 'YYYY-MM-DD'), 'uploaded', coalesce(a.uploaded, 0), 'versions', coalesce(a.versions, 0)) order by k.b), '[]'::jsonb)
                from buckets k left join added a on a.b = k.b),
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', actor, 'name', name, 'actions', actions, 'added', added, 'opened', opened) order by actions desc, name), '[]'::jsonb) from people),
    'actions', (select coalesce(jsonb_agg(jsonb_build_object('action', action, 'count', n) order by n desc, action), '[]'::jsonb) from actions),
    'types', (select coalesce(jsonb_agg(jsonb_build_object('ending', ending, 'files', files, 'bytes', bytes) order by files desc, ending), '[]'::jsonb) from types),
    'categories', (select coalesce(jsonb_agg(jsonb_build_object('name', name, 'files', files) order by files desc, name), '[]'::jsonb) from categories),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'files', n) order by n desc), '[]'::jsonb) from (select status, count(*) as n from live group by 1) s),
    'approvals', (select coalesce(jsonb_agg(jsonb_build_object('name', approval_state, 'files', n) order by n desc), '[]'::jsonb) from (select approval_state, count(*) as n from live group by 1) s),
    'clients', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'files', files, 'bytes', bytes) order by files desc, name), '[]'::jsonb) from clients),
    'opened', (select coalesce(jsonb_agg(jsonb_build_object('id', target_id, 'name', name, 'times', times, 'people', people) order by times desc, name), '[]'::jsonb) from opened))
$$;

revoke execute on function public.dashboard_summary(uuid, integer, text) from public, anon, authenticated;
grant execute on function public.dashboard_summary(uuid, integer, text) to service_role;
