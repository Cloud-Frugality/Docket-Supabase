-- The dashboard's numbers, narrowed by what was clicked on it (p_filter): a person, an action, a day, week or
-- month, kinds of file (their endings), a client, a category, a status or an approval. A pick about files
-- narrows the files held, and what was done to those files alone; a pick about what was done narrows that, and
-- the files held to the ones it touched. The chart a pick was made on still counts its other marks, so the
-- pick shows among them. audit_administration checks what it is sent before it calls this.
drop function if exists public.dashboard_summary(uuid, integer, text);

create or replace function public.dashboard_summary(p_team uuid, p_days integer, p_zone text, p_filter jsonb default '{}'::jsonb)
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
  ), pick as (
    select nullif(p_filter->>'person', '')::uuid as person,
           nullif(p_filter->>'action', '') as action,
           case when jsonb_typeof(p_filter->'endings') = 'array' then array(select jsonb_array_elements_text(p_filter->'endings')) end as endings,
           nullif(p_filter->>'client', '')::uuid as client,
           nullif(p_filter->>'category', '') as category,
           nullif(p_filter->>'status', '') as status,
           nullif(p_filter->>'approval', '') as approval,
           nullif(p_filter->>'from', '')::date as day
  ), k as (
    select pick.*,
           (endings is not null or client is not null or category is not null or status is not null or approval is not null) as by_file,
           (person is not null or action is not null or day is not null) as by_log,
           day::timestamp at time zone p_zone as day_from,
           (day + ('1 ' || edge.step)::interval) at time zone p_zone as day_to
      from pick, edge
  ), fx as (
    -- Every file of the team, with which of the picks about files it meets.
    select f.id, f.archived_at, f.size_bytes, f.file_name, f.category_id, f.client_id, f.status, f.approval_state, f.on_hold, f.version_count, f.latest_version_id,
           (k.endings is null or coalesce(lower(substring(f.file_name from '\.([^.]+)$')), '') = any(k.endings)) as k_kind,
           (k.client is null or f.client_id = k.client) as k_client,
           (k.category is null or case when k.category = 'none' then f.category_id is null else f.category_id::text = k.category end) as k_category,
           (k.status is null or f.status = k.status) as k_status,
           (k.approval is null or f.approval_state = k.approval) as k_approval
      from public.files f cross join k
     where (p_team is null or f.team_id = p_team)
  ), lx as (
    -- Every line of the period, with which of the picks about what was done it meets. With a pick about files
    -- on, only a line about a file that meets them all counts.
    select a.at, a.actor, a.actor_name, a.action, a.target_kind, a.target_id, a.target_name,
           (k.person is null or a.actor = k.person) as k_person,
           (k.action is null or a.action = k.action) as k_action,
           (k.day is null or (a.at >= k.day_from and a.at < k.day_to)) as k_day,
           (not k.by_file or coalesce(f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval, false)) as k_file
      from public.audit_log a
     cross join edge
     cross join k
      left join fx f on k.by_file and a.target_kind = 'file' and f.id = a.target_id
     where a.at >= edge.since and (p_team is null or a.team_id = p_team)
  ), touched as (
    select distinct l.target_id as id
      from lx l cross join k
     where k.by_log and l.target_kind = 'file' and l.k_person and l.k_action and l.k_day
  ), fxl as (
    select f.*, (not k.by_log or t.id is not null) as k_log
      from fx f cross join k left join touched t on t.id = f.id
  ), held as (
    select * from fxl where archived_at is null
  ), live as (
    select * from held where k_kind and k_client and k_category and k_status and k_approval and k_log
  ), log as (
    select * from lx where k_person and k_action and k_day and k_file
  ), earlier as (
    -- The span before, by the same picks, but for the day: there is no day before to set it against.
    select a.actor, a.action, a.target_kind
      from public.audit_log a
     cross join edge
     cross join k
      left join fx f on k.by_file and a.target_kind = 'file' and f.id = a.target_id
     where a.at >= edge.before and a.at < edge.since and (p_team is null or a.team_id = p_team)
       and (k.person is null or a.actor = k.person)
       and (k.action is null or a.action = k.action)
       and (not k.by_file or coalesce(f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval, false))
  ), buckets as (
    select generate_series(date_trunc(edge.step, (edge.today - (edge.days - 1))::timestamp), edge.today::timestamp, ('1 ' || edge.step)::interval) as b
      from edge
  ), added as (
    select date_trunc(edge.step, l.at at time zone p_zone) as b,
           count(*) filter (where l.action = 'uploaded') as uploaded,
           count(*) filter (where l.action = 'version_added') as versions
      from lx l, edge
     where l.target_kind = 'file' and l.action in ('uploaded', 'version_added') and l.k_person and l.k_action and l.k_file
     group by 1
  ), people as (
    -- The one picked is always among them, however little they did.
    select l.actor,
           coalesce(private.person_name(l.actor), max(l.actor_name), 'Unknown') as name,
           count(*) as actions,
           count(*) filter (where l.action in ('uploaded', 'version_added')) as added,
           count(*) filter (where l.action in ('opened', 'viewed')) as opened
      from lx l
     where l.actor is not null and l.k_action and l.k_day and l.k_file
     group by l.actor
     order by (l.actor = (select person from k)) desc nulls last, 3 desc, 2
     limit 10
  ), actions as (
    select l.action, count(*) as n
      from lx l
     where l.k_person and l.k_day and l.k_file
     group by 1
     order by (l.action = (select action from k)) desc nulls last, 2 desc, 1
     limit 10
  ), types as (
    select coalesce(lower(substring(f.file_name from '\.([^.]+)$')), '') as ending, count(*) as files, coalesce(sum(f.size_bytes), 0) as bytes
      from held f
     where f.k_client and f.k_category and f.k_status and f.k_approval and f.k_log
     group by 1 order by 2 desc, 1 limit 40
  ), categories as (
    select c.id, coalesce(c.name, 'No Category') as name, count(*) as files
      from held f left join public.document_categories c on c.id = f.category_id
     where f.k_kind and f.k_client and f.k_status and f.k_approval and f.k_log
     group by c.id, c.name
     order by (coalesce(c.id::text, 'none') = (select category from k)) desc nulls last, 3 desc, 2
     limit 8
  ), clients as (
    select c.id, c.name, count(*) as files, coalesce(sum(f.size_bytes), 0) as bytes
      from held f join public.clients c on c.id = f.client_id
     where f.k_kind and f.k_category and f.k_status and f.k_approval and f.k_log
     group by c.id, c.name
     order by (c.id = (select client from k)) desc nulls last, 3 desc, 2
     limit 8
  ), opened as (
    select l.target_id, (array_agg(l.target_name order by l.at desc))[1] as name, count(*) as times, count(distinct l.actor) as people
      from log l
     where l.target_kind = 'file' and l.action in ('opened', 'viewed') and l.target_id is not null
     group by l.target_id order by 3 desc, 2 limit 8
  ), decided as (
    select count(*) as n, avg(extract(epoch from (v.decided_at - v.submitted_at)) / 3600.0) as hours
      from public.file_versions v join fxl f on f.id = v.file_id, edge
     where v.decided_at >= edge.since and v.submitted_at is not null
       and f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval and f.k_log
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
      'inBin', (select count(*) from fxl f where f.archived_at is not null and f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval and f.k_log)),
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
    'added', (select coalesce(jsonb_agg(jsonb_build_object('from', to_char(b.b, 'YYYY-MM-DD'), 'uploaded', coalesce(a.uploaded, 0), 'versions', coalesce(a.versions, 0)) order by b.b), '[]'::jsonb)
                from buckets b left join added a on a.b = b.b),
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', actor, 'name', name, 'actions', actions, 'added', added, 'opened', opened) order by actions desc, name), '[]'::jsonb) from people),
    'actions', (select coalesce(jsonb_agg(jsonb_build_object('action', action, 'count', n) order by n desc, action), '[]'::jsonb) from actions),
    'types', (select coalesce(jsonb_agg(jsonb_build_object('ending', ending, 'files', files, 'bytes', bytes) order by files desc, ending), '[]'::jsonb) from types),
    'categories', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'files', files) order by files desc, name), '[]'::jsonb) from categories),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'files', n) order by n desc), '[]'::jsonb)
                   from (select status, count(*) as n from held where k_kind and k_client and k_category and k_approval and k_log group by 1) s),
    'approvals', (select coalesce(jsonb_agg(jsonb_build_object('name', approval_state, 'files', n) order by n desc), '[]'::jsonb)
                    from (select approval_state, count(*) as n from held where k_kind and k_client and k_category and k_status and k_log group by 1) s),
    'clients', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'files', files, 'bytes', bytes) order by files desc, name), '[]'::jsonb) from clients),
    'opened', (select coalesce(jsonb_agg(jsonb_build_object('id', target_id, 'name', name, 'times', times, 'people', people) order by times desc, name), '[]'::jsonb) from opened))
$$;

revoke execute on function public.dashboard_summary(uuid, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.dashboard_summary(uuid, integer, text, jsonb) to service_role;
