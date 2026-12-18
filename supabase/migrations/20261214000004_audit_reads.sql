-- Reading the audit log. Who may read which lines is checked by the audit_administration function before
-- it calls these; they only narrow and page.

-- A page of lines, newest first. p_team or p_engagement narrows to one team's or one engagement's lines.
-- The days are whole days in p_zone. p_search is looked for in the item's name, the person's name and the
-- detail, with % and _ read as themselves. p_before_at and p_before_id are the last line of the page before.
create or replace function public.audit_entries(
  p_team uuid,
  p_engagement uuid,
  p_from date,
  p_to date,
  p_zone text,
  p_actors uuid[],
  p_actions text[],
  p_kinds text[],
  p_search text,
  p_before_at timestamptz,
  p_before_id bigint,
  p_limit integer
)
returns setof public.audit_log
language sql
stable
set search_path = ''
as $$
  with find as (
    select '%' || replace(replace(replace(p_search, '\', '\\'), '%', '\%'), '_', '\_') || '%' as pattern
  )
  select a.*
    from public.audit_log a, find
   where (p_team is null or a.team_id = p_team)
     and (p_engagement is null or a.engagement_id = p_engagement)
     and (p_from is null or a.at >= (p_from::timestamp at time zone p_zone))
     and (p_to is null or a.at < ((p_to + 1)::timestamp at time zone p_zone))
     and (p_actors is null or a.actor = any (p_actors))
     and (p_actions is null or a.action = any (p_actions))
     and (p_kinds is null or a.target_kind = any (p_kinds))
     and (p_search is null or a.target_name ilike find.pattern or a.actor_name ilike find.pattern or a.detail ilike find.pattern)
     and (p_before_at is null or (a.at, a.id) < (p_before_at, p_before_id))
   order by a.at desc, a.id desc
   limit greatest(1, least(coalesce(p_limit, 100), 1000))
$$;

-- The people who have a line in a team's, an engagement's or the whole log, by name, for the filter.
-- Someone since deleted has no profile and is left out.
create or replace function public.audit_people(p_team uuid, p_engagement uuid, p_limit integer default 1000)
returns table (id uuid, name text)
language sql
stable
set search_path = ''
as $$
  select p.id, private.person_name(p.id)
    from public.profiles p
   where exists (
           select 1 from public.audit_log a
            where a.actor = p.id
              and (p_team is null or a.team_id = p_team)
              and (p_engagement is null or a.engagement_id = p_engagement))
   order by 2, 1
   limit greatest(1, least(coalesce(p_limit, 1000), 1000))
$$;

revoke execute on function
  public.audit_entries(uuid, uuid, date, date, text, uuid[], text[], text[], text, timestamptz, bigint, integer),
  public.audit_people(uuid, uuid, integer)
  from public, anon, authenticated;
grant execute on function
  public.audit_entries(uuid, uuid, date, date, text, uuid[], text[], text[], text, timestamptz, bigint, integer),
  public.audit_people(uuid, uuid, integer)
  to service_role;
