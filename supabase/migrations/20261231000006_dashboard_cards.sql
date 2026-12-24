-- The dashboard's numbers about cards, beside dashboard_summary's about files: the cards on the boards that
-- are not archived, for everything or one team. A card is open while it is not archived and not in a Done
-- stage; it finished when it entered the Done stage it is in. Of the dashboard's picks only two mean anything
-- to a card: a person (the cards given to them) and a client (its boards and its engagements' boards). The
-- people chart leaves the person out, so it keeps its other marks. audit_administration checks who may read.
create or replace function public.dashboard_cards(p_team uuid, p_days integer, p_zone text, p_filter jsonb default '{}'::jsonb)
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
  ), k as (
    select nullif(p_filter->>'person', '')::uuid as person, nullif(p_filter->>'client', '')::uuid as client
  ), cx as (
    select c.id, c.due_date, c.priority, c.status, c.created_at, c.entered_at, c.archived_at, col.done, b.id as board_id, b.name as board,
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
    select * from mine where archived_at is null and not done
  ), buckets as (
    select generate_series(date_trunc(edge.step, (edge.today - (edge.days - 1))::timestamp), edge.today::timestamp, ('1 ' || edge.step)::interval) as b
      from edge
  ), made as (
    select date_trunc(edge.step, c.created_at at time zone p_zone) as b, count(*) as n from mine c, edge where c.created_at >= edge.since group by 1
  ), finished as (
    select date_trunc(edge.step, c.entered_at at time zone p_zone) as b, count(*) as n from mine c, edge where c.done and c.entered_at >= edge.since group by 1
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
  )
  select jsonb_build_object(
    'open', (select count(*) from open),
    'overdue', (select count(*) from open, edge where due_date < edge.today),
    'dueSoon', (select count(*) from open, edge where due_date >= edge.today and due_date < edge.today + 7),
    'later', (select count(*) from open, edge where due_date >= edge.today + 7),
    'noDue', (select count(*) from open where due_date is null),
    'unassigned', (select count(*) from open c where not exists (select 1 from public.board_card_assignees a where a.card_id = c.id)),
    'created', (select count(*) from mine, edge where created_at >= edge.since),
    'finished', (select count(*) from mine, edge where done and entered_at >= edge.since),
    'finishHours', (select round(avg(extract(epoch from (entered_at - created_at)) / 3600.0)::numeric, 1) from mine, edge where done and entered_at >= edge.since),
    'createdBefore', (select count(*) from mine, edge where created_at >= edge.before and created_at < edge.since),
    'finishedBefore', (select count(*) from mine, edge where done and entered_at >= edge.before and entered_at < edge.since),
    'flow', (select coalesce(jsonb_agg(jsonb_build_object('from', to_char(b.b, 'YYYY-MM-DD'), 'created', coalesce(m.n, 0), 'finished', coalesce(f.n, 0)) order by b.b), '[]'::jsonb)
               from buckets b left join made m on m.b = b.b left join finished f on f.b = b.b),
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'cards', cards, 'overdue', overdue) order by cards desc, name), '[]'::jsonb) from people),
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'cards', cards, 'overdue', overdue) order by cards desc, name), '[]'::jsonb) from boards),
    'priorities', (select coalesce(jsonb_agg(jsonb_build_object('name', priority, 'cards', n) order by n desc), '[]'::jsonb) from (select coalesce(priority, 'medium') as priority, count(*) as n from open group by 1) s),
    'statuses', (select coalesce(jsonb_agg(jsonb_build_object('name', status, 'cards', n) order by n desc), '[]'::jsonb) from (select coalesce(status, 'not_started') as status, count(*) as n from open group by 1) s))
$$;

revoke execute on function public.dashboard_cards(uuid, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.dashboard_cards(uuid, integer, text, jsonb) to service_role;
