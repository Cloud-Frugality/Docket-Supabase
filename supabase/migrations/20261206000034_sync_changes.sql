-- The Docket folder asked for sync log lines after the last id it had seen. Ids are handed out when a line
-- is written, not when its change is saved, so a slow change could save a line with a lower id after a
-- reader had moved past it, and that reader never heard of it.
--
-- Each line now carries the number of the transaction that wrote it, and a reader is given the lines of
-- every transaction that has finished since it last asked: everything from where it left off up to the
-- oldest transaction still running. Nothing is skipped and nothing is given twice. A change waits while an
-- older transaction is still open, which is normally no time at all.
--
-- The lines already there take this migration's own number (no rewrite of the table).
alter table public.sync_log add column txid bigint not null default txid_current();
create index sync_log_txid on public.sync_log (txid, id);

-- What a reader passes back next time is the transaction number plus this, so an id kept from before
-- (always far smaller) is told apart and answered with "read everything again".
create or replace function public.sync_changes(p_since bigint, p_teams uuid[], p_limit integer)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with edge as (
    select txid_snapshot_xmin(txid_current_snapshot()) as upto, 1099511627776::bigint as base
  ),
  found as (
    select s.id, s.kind, s.action, s.parent_id
      from public.sync_log s, edge
     where p_since >= edge.base and p_since - edge.base <= edge.upto
       and s.txid >= p_since - edge.base and s.txid < edge.upto
       -- No teams named is every team (a global admin).
       and (p_teams is null or s.team_id = any(p_teams))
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
revoke execute on function public.sync_changes(bigint, uuid[], integer) from public, anon, authenticated;
grant execute on function public.sync_changes(bigint, uuid[], integer) to service_role;
