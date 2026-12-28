-- A line written before 2026-12-28 can name, in its detail, a place the reader doesn't see (where a file was
-- copied or moved to). The page hides that name, but the search still matched it, so a project owner searching
-- for a client's name could learn that some line in their scope once named it. p_detail_from says from when a
-- line's detail may be searched: the app's function sends the day place names went in by id for anyone but an
-- auditor, who sees every name anyway. Null searches every detail, as before, so a function deployed before
-- this keeps working.

drop function if exists public.audit_entries(uuid, uuid, date, date, text, uuid[], text[], text[], text, timestamptz, bigint, integer);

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
  p_limit integer,
  p_detail_from timestamptz default null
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
     and (p_search is null or a.target_name ilike find.pattern or a.actor_name ilike find.pattern
          or ((p_detail_from is null or a.at >= p_detail_from) and a.detail ilike find.pattern))
     and (p_before_at is null or (a.at, a.id) < (p_before_at, p_before_id))
   order by a.at desc, a.id desc
   limit greatest(1, least(coalesce(p_limit, 100), 1000))
$$;

revoke execute on function
  public.audit_entries(uuid, uuid, date, date, text, uuid[], text[], text[], text, timestamptz, bigint, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function
  public.audit_entries(uuid, uuid, date, date, text, uuid[], text[], text[], text, timestamptz, bigint, integer, timestamptz)
  to service_role;
