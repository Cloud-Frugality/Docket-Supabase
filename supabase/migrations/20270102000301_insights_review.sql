-- The Insights page after the design review. Everything the reads gave before is still given, in the same
-- shape, for the Dockets already installed; what is new is added beside it.
--
-- dashboard_summary and dashboard_cards take two days (p_start, p_end) in place of the last p_days, for a
-- calendar month or any span picked. The files' numbers add: the median time to a decision, what each day,
-- week or month held for the small trend lines (files opened, people active, bytes added, files waiting at its
-- end, decisions), how many people the team has, how long the waiting files have waited, the lists that need
-- someone (Needs Attention), and the people opening far more files than they usually do. The cards' add the
-- blocked, the overdue at the span's start, the median time to finish, the open and overdue at the end of
-- each day, week or month, and the open cards by how long they have been open, with the oldest named.
-- dashboard_card_list lists the cards one of those numbers counts. audit_administration checks who may read.

-- ---------------------------------------------------------------- the files

drop function if exists public.dashboard_summary(uuid, integer, text, jsonb);

create or replace function public.dashboard_summary(p_team uuid, p_days integer, p_zone text, p_filter jsonb default '{}'::jsonb, p_start date default null, p_end date default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with span as (
    select (now() at time zone p_zone)::date as today,
           coalesce(case when p_start is not null then p_end end, (now() at time zone p_zone)::date) as ends,
           case when p_start is not null and p_end is not null then greatest(1, least(p_end - p_start + 1, 366))
                else greatest(1, least(coalesce(p_days, 30), 366)) end as days
  ), edge as (
    select days, today, ends,
           (ends - (days - 1))::timestamp at time zone p_zone as since,
           (ends + 1)::timestamp at time zone p_zone as until,
           (ends - (2 * days - 1))::timestamp at time zone p_zone as before,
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
           f.updated_at, f.version_created_at, f.retain_until,
           (k.endings is null or coalesce(lower(substring(f.file_name from '\.([^.]+)$')), '') = any(k.endings)) as k_kind,
           (k.client is null or f.client_id = k.client) as k_client,
           (k.category is null or case when k.category = 'none' then f.category_id is null else f.category_id::text = k.category end) as k_category,
           (k.status is null or f.status = k.status) as k_status,
           (k.approval is null or f.approval_state = k.approval) as k_approval
      from public.files f cross join k
     where (p_team is null or f.team_id = p_team)
  ), lx as (
    -- Every line of the span, with which of the picks about what was done it meets. With a pick about files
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
     where a.at >= edge.since and a.at < edge.until and (p_team is null or a.team_id = p_team)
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
    -- Each day, week or month, with when it ends: now, for the one under way.
    select b, least((b + ('1 ' || edge.step)::interval) at time zone p_zone, now()) as b_end
      from edge, generate_series(date_trunc(edge.step, (edge.ends - (edge.days - 1))::timestamp), edge.ends::timestamp, ('1 ' || edge.step)::interval) as b
  ), added as (
    -- Each day, week or month: files added, new versions and files opened, and who was active.
    select date_trunc(edge.step, l.at at time zone p_zone) as b,
           count(*) filter (where l.target_kind = 'file' and l.action = 'uploaded') as uploaded,
           count(*) filter (where l.target_kind = 'file' and l.action = 'version_added') as versions,
           count(*) filter (where l.target_kind = 'file' and l.action in ('opened', 'viewed')) as opened,
           count(distinct l.actor) as people
      from lx l, edge
     where l.k_person and l.k_action and l.k_file
     group by 1
  ), grown as (
    -- The bytes each one added, for storage's trend: every version of the files held, as the total counts them.
    select date_trunc(edge.step, v.created_at at time zone p_zone) as b, sum(v.size_bytes) as bytes
      from public.file_versions v join live f on f.id = v.file_id, edge
     where v.created_at >= edge.since and v.created_at < edge.until
     group by 1
  ), asked as materialized (
    -- Every version sent for approval of the files held, for what waited at the end of each.
    select v.submitted_at, v.decided_at
      from public.file_versions v join live f on f.id = v.file_id
     where v.submitted_at is not null
  ), decisions as (
    -- Decisions in the span and the one before, in hours from being sent.
    select v.decided_at, extract(epoch from (v.decided_at - v.submitted_at)) / 3600.0 as hours
      from public.file_versions v join fxl f on f.id = v.file_id, edge
     where v.decided_at >= edge.before and v.decided_at < edge.until and v.submitted_at is not null
       and f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval and f.k_log
  ), decided as (
    -- The mean is kept for the Dockets that show it; the median is what one forgotten file can't double.
    select count(*) as n, avg(d.hours) as hours, percentile_cont(0.5) within group (order by d.hours) as median
      from decisions d, edge where d.decided_at >= edge.since
  ), decided_before as (
    select count(*) as n, percentile_cont(0.5) within group (order by d.hours) as median
      from decisions d, edge where d.decided_at < edge.since
  ), decided_each as (
    select date_trunc(edge.step, d.decided_at at time zone p_zone) as b, count(*) as n, percentile_cont(0.5) within group (order by d.hours) as median
      from decisions d, edge where d.decided_at >= edge.since
     group by 1
  ), waiting as (
    -- The files waiting now, by the day their latest version was sent, where the reader is.
    select (v.submitted_at at time zone p_zone)::date as sent
      from live f join public.file_versions v on v.id = f.latest_version_id
     where f.approval_state = 'pending' and v.submitted_at is not null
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
  ), opens as (
    -- Files opened (a download is an open) by each person, in the span and in the 90 days before it.
    select a.actor,
           count(*) filter (where a.at >= edge.since) as opened,
           count(*) filter (where a.at < edge.since) as before90
      from public.audit_log a, edge
     where a.action = 'opened' and a.target_kind = 'file' and a.actor is not null
       and a.at >= edge.since - interval '90 days' and a.at < edge.until
       and (p_team is null or a.team_id = p_team)
     group by a.actor
  ), unusual as (
    -- At least five times their own usual for a span this long, and never fewer than twenty (dashboard-rules.ts).
    select o.actor, coalesce(private.person_name(o.actor), 'Unknown') as name, o.opened,
           round(o.before90 * edge.days / 90.0, 1) as usual,
           o.opened / greatest(o.before90 * edge.days / 90.0, 1) as times
      from opens o, edge
     where o.opened >= 20 and o.opened >= 5 * greatest(o.before90 * edge.days / 90.0, 1)
     order by 5 desc, o.opened desc
     limit 5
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
      'inBin', (select count(*) from fxl f where f.archived_at is not null and f.k_kind and f.k_client and f.k_category and f.k_status and f.k_approval and f.k_log),
      'people', (select count(*) from public.profiles p
                  where p.status = 'active' and (p_team is null or exists (select 1 from public.team_members m where m.team_id = p_team and m.user_id = p.id))),
      'waitingUnder2', (select count(*) from waiting, edge where sent > edge.today - 2),
      'waiting2To7', (select count(*) from waiting, edge where sent <= edge.today - 2 and sent > edge.today - 7),
      'waitingOver7', (select count(*) from waiting, edge where sent <= edge.today - 7)),
    'period', jsonb_build_object(
      'uploaded', (select count(*) from log where target_kind = 'file' and action = 'uploaded'),
      'versions', (select count(*) from log where target_kind = 'file' and action = 'version_added'),
      'opened', (select count(*) from log where target_kind = 'file' and action in ('opened', 'viewed')),
      'actions', (select count(*) from log),
      'people', (select count(distinct actor) from log),
      'decided', (select n from decided),
      'decisionHours', (select round(hours::numeric, 1) from decided),
      'decisionMedianHours', (select round(median::numeric, 1) from decided),
      'bytes', (select coalesce(sum(bytes), 0) from grown)),
    'before', jsonb_build_object(
      'uploaded', (select count(*) from earlier where target_kind = 'file' and action = 'uploaded'),
      'versions', (select count(*) from earlier where target_kind = 'file' and action = 'version_added'),
      'opened', (select count(*) from earlier where target_kind = 'file' and action in ('opened', 'viewed')),
      'actions', (select count(*) from earlier),
      'people', (select count(distinct actor) from earlier),
      'decided', (select n from decided_before),
      'decisionMedianHours', (select round(median::numeric, 1) from decided_before)),
    'added', (select coalesce(jsonb_agg(jsonb_build_object(
                'from', to_char(b.b, 'YYYY-MM-DD'), 'uploaded', coalesce(a.uploaded, 0), 'versions', coalesce(a.versions, 0),
                'opened', coalesce(a.opened, 0), 'people', coalesce(a.people, 0), 'bytes', coalesce(g.bytes, 0),
                'waiting', (select count(*) from asked s where s.submitted_at < b.b_end and (s.decided_at is null or s.decided_at >= b.b_end)),
                'decided', coalesce(d.n, 0), 'decisionHours', round(d.median::numeric, 1)) order by b.b), '[]'::jsonb)
                from buckets b left join added a on a.b = b.b left join grown g on g.b = b.b left join decided_each d on d.b = b.b),
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', actor, 'name', name, 'actions', actions, 'added', added, 'opened', opened) order by actions desc, name), '[]'::jsonb) from people),
    'actions', (select coalesce(jsonb_agg(jsonb_build_object('action', action, 'count', n) order by n desc, action), '[]'::jsonb) from actions),
    'types', (select coalesce(jsonb_agg(jsonb_build_object('ending', ending, 'files', files, 'bytes', bytes) order by files desc, ending), '[]'::jsonb) from types),
    'categories', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'files', files) order by files desc, name), '[]'::jsonb) from categories),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'files', n) order by n desc), '[]'::jsonb)
                   from (select status, count(*) as n from held where k_kind and k_client and k_category and k_approval and k_log group by 1) s),
    'approvals', (select coalesce(jsonb_agg(jsonb_build_object('name', approval_state, 'files', n) order by n desc), '[]'::jsonb)
                    from (select approval_state, count(*) as n from held where k_kind and k_client and k_category and k_status and k_log group by 1) s),
    'clients', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'files', files, 'bytes', bytes) order by files desc, name), '[]'::jsonb) from clients),
    'opened', (select coalesce(jsonb_agg(jsonb_build_object('id', target_id, 'name', name, 'times', times, 'people', people) order by times desc, name), '[]'::jsonb) from opened),
    -- What needs someone, each as Advanced Find can list it: by the day, where the reader is.
    'attention', jsonb_build_object(
      'waitingOver7', (select count(*) from waiting, edge where sent <= edge.today - 7),
      'sentBack', (select count(*) from live where approval_state = 'sent_back'),
      'noCategory', (select count(*) from live where category_id is null),
      'staleDrafts', (select count(*) from live, edge where status = 'Draft'
                        and greatest(updated_at, version_created_at) < (edge.today - 89)::timestamp at time zone p_zone),
      'retentionEnding', (select count(*) from live, edge where retain_until between edge.today and edge.today + 30)),
    'unusual', (select coalesce(jsonb_agg(jsonb_build_object(
                  'id', u.actor, 'name', u.name, 'opened', u.opened, 'usual', u.usual,
                  'series', (select jsonb_agg(coalesce(s.n, 0) order by b.b)
                               from buckets b
                               left join (select date_trunc(edge.step, a.at at time zone p_zone) as b, count(*) as n
                                            from public.audit_log a, edge
                                           where a.actor = u.actor and a.action = 'opened' and a.target_kind = 'file'
                                             and a.at >= edge.since and a.at < edge.until and (p_team is null or a.team_id = p_team)
                                           group by 1) s on s.b = b.b)) order by u.times desc, u.opened desc), '[]'::jsonb)
                  from unusual u))
$$;

revoke execute on function public.dashboard_summary(uuid, integer, text, jsonb, date, date) from public, anon, authenticated;
grant execute on function public.dashboard_summary(uuid, integer, text, jsonb, date, date) to service_role;

-- ---------------------------------------------------------------- the cards

drop function if exists public.dashboard_cards(uuid, integer, text, jsonb);

create or replace function public.dashboard_cards(p_team uuid, p_days integer, p_zone text, p_filter jsonb default '{}'::jsonb, p_start date default null, p_end date default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with span as (
    select (now() at time zone p_zone)::date as today,
           coalesce(case when p_start is not null then p_end end, (now() at time zone p_zone)::date) as ends,
           case when p_start is not null and p_end is not null then greatest(1, least(p_end - p_start + 1, 366))
                else greatest(1, least(coalesce(p_days, 30), 366)) end as days
  ), edge as (
    select days, today, ends,
           ends - (days - 1) as first_day,
           (ends - (days - 1))::timestamp at time zone p_zone as since,
           (ends + 1)::timestamp at time zone p_zone as until,
           (ends - (2 * days - 1))::timestamp at time zone p_zone as before,
           case when days <= 31 then 'day' when days <= 92 then 'week' else 'month' end as step
      from span
  ), k as (
    select nullif(p_filter->>'person', '')::uuid as person, nullif(p_filter->>'client', '')::uuid as client
  ), cx as (
    select c.id, c.code, c.title, c.due_date, c.priority, c.status, c.created_at, c.entered_at, c.archived_at, col.done, col.name as stage,
           b.id as board_id, b.name as board,
           (k.person is null or exists (select 1 from public.board_card_assignees a where a.card_id = c.id and a.profile_id = k.person)) as k_person
      from public.board_cards c
      join public.boards b on b.id = c.board_id
      join public.board_columns col on col.id = c.column_id
      left join public.engagements e on e.id = b.engagement_id
     cross join k
     where b.archived_at is null and (p_team is null or b.team_id = p_team)
       and (k.client is null or b.client_id = k.client or e.client_id = k.client)
  ), mine as (
    select * from cx where k_person
  ), open as (
    select o.*, edge.today - (o.created_at at time zone p_zone)::date as age
      from mine o, edge where o.archived_at is null and not o.done
  ), buckets as (
    -- Each day, week or month, with when it ends and the day after it: now and today, for the one under way.
    select b, least((b + ('1 ' || edge.step)::interval) at time zone p_zone, now()) as b_end, least((b + ('1 ' || edge.step)::interval)::date, edge.today) as b_day
      from edge, generate_series(date_trunc(edge.step, (edge.ends - (edge.days - 1))::timestamp), edge.ends::timestamp, ('1 ' || edge.step)::interval) as b
  ), made as (
    select date_trunc(edge.step, c.created_at at time zone p_zone) as b, count(*) as n
      from mine c, edge where c.created_at >= edge.since and c.created_at < edge.until group by 1
  ), finishes as (
    -- Cards finished in the span and the one before, in hours from being added.
    select c.entered_at, extract(epoch from (c.entered_at - c.created_at)) / 3600.0 as hours
      from mine c, edge where c.done and c.entered_at >= edge.before and c.entered_at < edge.until
  ), finished as (
    select date_trunc(edge.step, f.entered_at at time zone p_zone) as b, count(*) as n, percentile_cont(0.5) within group (order by f.hours) as median
      from finishes f, edge where f.entered_at >= edge.since group by 1
  ), people as (
    select a.profile_id as id, coalesce(private.person_name(a.profile_id), 'Unknown') as name, count(*) as cards,
           count(*) filter (where c.due_date < edge.today) as overdue
      from cx c join public.board_card_assignees a on a.card_id = c.id, edge
     where c.archived_at is null and not c.done
     group by a.profile_id
     order by (a.profile_id = (select person from k)) desc nulls last, 3 desc, 2
     limit 8
  ), boards as (
    select c.board_id as id, c.board as name, count(*) as cards, count(*) filter (where c.due_date < edge.today) as overdue
      from open c, edge group by c.board_id, c.board order by 3 desc, 2 limit 8
  ), oldest as (
    select * from open order by created_at, id limit 1
  )
  select jsonb_build_object(
    'open', (select count(*) from open),
    'overdue', (select count(*) from open, edge where due_date < edge.today),
    'dueSoon', (select count(*) from open, edge where due_date >= edge.today and due_date < edge.today + 7),
    'later', (select count(*) from open, edge where due_date >= edge.today + 7),
    'noDue', (select count(*) from open where due_date is null),
    'unassigned', (select count(*) from open c where not exists (select 1 from public.board_card_assignees a where a.card_id = c.id)),
    'blocked', (select count(*) from open where status = 'blocked'),
    -- Overdue as it stood when the span began: open then (added, not yet finished or archived) and due before it.
    'overdueBefore', (select count(*) from mine c, edge
                       where c.created_at < edge.since and (c.archived_at is null or c.archived_at >= edge.since)
                         and not (c.done and c.entered_at < edge.since) and c.due_date < edge.first_day),
    'created', (select count(*) from mine, edge where created_at >= edge.since and created_at < edge.until),
    'finished', (select count(*) from finishes, edge where entered_at >= edge.since),
    'finishHours', (select round(avg(hours)::numeric, 1) from finishes, edge where entered_at >= edge.since),
    'finishMedianHours', (select round((percentile_cont(0.5) within group (order by hours))::numeric, 1) from finishes, edge where entered_at >= edge.since),
    'finishMedianHoursBefore', (select round((percentile_cont(0.5) within group (order by hours))::numeric, 1) from finishes, edge where entered_at < edge.since),
    'createdBefore', (select count(*) from mine, edge where created_at >= edge.before and created_at < edge.since),
    'finishedBefore', (select count(*) from finishes, edge where entered_at < edge.since),
    'flow', (select coalesce(jsonb_agg(jsonb_build_object(
               'from', to_char(b.b, 'YYYY-MM-DD'), 'created', coalesce(m.n, 0), 'finished', coalesce(f.n, 0), 'finishHours', round(f.median::numeric, 1),
               'open', (select count(*) from mine c where c.created_at < b.b_end and (c.archived_at is null or c.archived_at >= b.b_end) and not (c.done and c.entered_at < b.b_end)),
               'overdue', (select count(*) from mine c where c.created_at < b.b_end and (c.archived_at is null or c.archived_at >= b.b_end) and not (c.done and c.entered_at < b.b_end)
                             and c.due_date < b.b_day)) order by b.b), '[]'::jsonb)
               from buckets b left join made m on m.b = b.b left join finished f on f.b = b.b),
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'cards', cards, 'overdue', overdue) order by cards desc, name), '[]'::jsonb) from people),
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'cards', cards, 'overdue', overdue) order by cards desc, name), '[]'::jsonb) from boards),
    'priorities', (select coalesce(jsonb_agg(jsonb_build_object('name', priority, 'cards', n) order by n desc), '[]'::jsonb) from (select coalesce(priority, 'medium') as priority, count(*) as n from open group by 1) s),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'cards', n) order by n desc), '[]'::jsonb) from (select coalesce(status, 'not_started') as status, count(*) as n from open group by 1) s),
    -- How long the open cards have been open: under a week, one to two weeks, two to four, one to two months, longer.
    'ages', jsonb_build_array(
      (select count(*) from open where age < 7),
      (select count(*) from open where age >= 7 and age < 14),
      (select count(*) from open where age >= 14 and age < 28),
      (select count(*) from open where age >= 28 and age < 60),
      (select count(*) from open where age >= 60)),
    'oldest', (select jsonb_build_object('id', o.id, 'code', o.code, 'title', o.title, 'boardId', o.board_id, 'board', o.board, 'stage', o.stage, 'days', o.age) from oldest o))
$$;

revoke execute on function public.dashboard_cards(uuid, integer, text, jsonb, date, date) from public, anon, authenticated;
grant execute on function public.dashboard_cards(uuid, integer, text, jsonb, date, date) to service_role;

-- The cards one of the dashboard's card numbers counts (dashboard-rules.ts names the lists), by the same scope
-- and picks: open, given to nobody, blocked, overdue, due in the next seven days, later, with no due date,
-- finished in the span, or open for so long (age0 to age4). At most p_limit, with how many there are.
create or replace function public.dashboard_card_list(p_team uuid, p_zone text, p_filter jsonb, p_which text, p_days integer default 30, p_start date default null, p_end date default null, p_limit integer default 200)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with span as (
    select (now() at time zone p_zone)::date as today,
           coalesce(case when p_start is not null then p_end end, (now() at time zone p_zone)::date) as ends,
           case when p_start is not null and p_end is not null then greatest(1, least(p_end - p_start + 1, 366))
                else greatest(1, least(coalesce(p_days, 30), 366)) end as days
  ), edge as (
    select today, (ends - (days - 1))::timestamp at time zone p_zone as since, (ends + 1)::timestamp at time zone p_zone as until from span
  ), k as (
    select nullif(p_filter->>'person', '')::uuid as person, nullif(p_filter->>'client', '')::uuid as client
  ), cx as (
    select c.id, c.code, c.title, c.due_date, c.status, c.priority, c.created_at, c.entered_at, c.archived_at, col.done, col.name as stage,
           b.id as board_id, b.name as board, edge.today - (c.created_at at time zone p_zone)::date as age,
           c.archived_at is null and not col.done as open
      from public.board_cards c
      join public.boards b on b.id = c.board_id
      join public.board_columns col on col.id = c.column_id
      left join public.engagements e on e.id = b.engagement_id
     cross join k
     cross join edge
     where b.archived_at is null and (p_team is null or b.team_id = p_team)
       and (k.client is null or b.client_id = k.client or e.client_id = k.client)
       and (k.person is null or exists (select 1 from public.board_card_assignees a where a.card_id = c.id and a.profile_id = k.person))
  ), picked as (
    select c.* from cx c, edge
     where case p_which
       when 'open' then c.open
       when 'unassigned' then c.open and not exists (select 1 from public.board_card_assignees a where a.card_id = c.id)
       when 'blocked' then c.open and c.status = 'blocked'
       when 'overdue' then c.open and c.due_date < edge.today
       when 'soon' then c.open and c.due_date >= edge.today and c.due_date < edge.today + 7
       when 'later' then c.open and c.due_date >= edge.today + 7
       when 'nodue' then c.open and c.due_date is null
       when 'finished' then c.done and c.entered_at >= edge.since and c.entered_at < edge.until
       when 'age0' then c.open and c.age < 7
       when 'age1' then c.open and c.age >= 7 and c.age < 14
       when 'age2' then c.open and c.age >= 14 and c.age < 28
       when 'age3' then c.open and c.age >= 28 and c.age < 60
       when 'age4' then c.open and c.age >= 60
       else false
     end
  ), ranked as (
    -- The most pressing first: by when it is due, the longest open first; finished ones the latest first.
    select p.*, row_number() over (order by case when p_which = 'finished' then null else p.due_date end nulls last,
                                            case when p_which = 'finished' then p.entered_at end desc nulls last,
                                            p.created_at, p.id) as n
      from picked p
  ), shown as (
    select * from ranked where n <= greatest(1, least(coalesce(p_limit, 200), 200))
  )
  select jsonb_build_object(
    'total', (select count(*) from picked),
    'cards', (select coalesce(jsonb_agg(jsonb_build_object(
                'id', s.id, 'code', s.code, 'title', s.title, 'boardId', s.board_id, 'board', s.board, 'stage', s.stage,
                'due', s.due_date, 'status', s.status, 'priority', s.priority, 'days', s.age,
                'people', (select coalesce(jsonb_agg(x.name order by x.name), '[]'::jsonb)
                             from (select coalesce(private.person_name(a.profile_id), 'Unknown') as name from public.board_card_assignees a where a.card_id = s.id) x)) order by s.n), '[]'::jsonb)
                from shown s))
$$;

revoke execute on function public.dashboard_card_list(uuid, text, jsonb, text, integer, date, date, integer) from public, anon, authenticated;
grant execute on function public.dashboard_card_list(uuid, text, jsonb, text, integer, date, date, integer) to service_role;
