-- The change feed gave a team's members the ids of every place whose list changed, locked ones they can't
-- see included, and so when each was busy. Given the reader (p_user), a line now names only a place they
-- see. A line on a place they don't is left out, unless it makes them read everything again anyway (a move
-- or a lock, which never names a place in the answer), so a file leaving for a hidden place still empties
-- the folder it left. Without p_user it reads as before, so the function deployed now keeps working until
-- it sends one.
drop function if exists public.sync_changes(bigint, uuid[], integer);
create or replace function public.sync_changes(p_since bigint, p_teams uuid[], p_limit integer, p_user uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with edge as (
    select txid_snapshot_xmin(txid_current_snapshot()) as upto, 1099511627776::bigint as base
  ),
  ctx as materialized (
    select private.access_context(p_user) as c where p_user is not null
  ),
  found as (
    select s.id, s.kind, s.action, s.parent_id
      from public.sync_log s, edge
     where p_since >= edge.base and p_since - edge.base <= edge.upto
       and s.txid >= p_since - edge.base and s.txid < edge.upto
       -- No teams named is every team (a global admin).
       and (p_teams is null or s.team_id = any(p_teams))
       -- A client's parent is its team, which they are in.
       and (p_user is null or s.parent_id is null or s.parent_id = s.team_id or s.action in ('moved', 'locked')
            or exists (select 1 from ctx, public.clients x
                        where x.id = s.parent_id and private.sees(ctx.c, x.team_id, array[x.id], case when x.restricted then x.id end, null))
            or exists (select 1 from ctx, public.engagements x
                        where x.id = s.parent_id and private.sees(ctx.c, x.team_id, array[x.client_id, x.id], x.lock_root, null))
            or exists (select 1 from ctx, public.document_folders x
                        where x.id = s.parent_id and private.sees(ctx.c, x.team_id, x.path, x.lock_root, null)))
     order by s.id
     limit greatest(1, least(coalesce(p_limit, 501), 5001))
  )
  select jsonb_build_object(
    'latest', edge.upto + edge.base,
    -- Nowhere to start from, or a mark this log can't follow: everything is read again.
    'stale', p_since is null or p_since < edge.base or p_since - edge.base > edge.upto,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'action', f.action, 'parent_id', f.parent_id) order by f.id) from found f), '[]'::jsonb))
  from edge
$$;
revoke execute on function public.sync_changes(bigint, uuid[], integer, uuid) from public, anon, authenticated;
grant execute on function public.sync_changes(bigint, uuid[], integer, uuid) to service_role;
