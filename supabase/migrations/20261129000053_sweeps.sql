-- The nightly clean-up, in the database. The recycle bin was emptied 50 files
-- at a time from the function, each with its own history insert, and "today"
-- was the function's clock while the delete guard read the database's, so
-- around midnight one refused row failed its whole batch. Now one function
-- picks what is past the bin period by the same day the guard reads, writes
-- the history lines together, deletes the rows and hands back the stored
-- paths. A second trims the tables that only grow.

-- How long a file's "opened" lines are kept, in months; null keeps them for good.
alter table public.organisations
  add column opened_events_keep_months integer check (opened_events_keep_months between 1 and 120);

create index if not exists document_events_created_at on public.document_events (created_at);
create index if not exists sync_log_at on public.sync_log (at);

-- One batch of the recycle bin: removed versions past the organisation's bin
-- period, oldest first, never one on hold, still retained, or under a client or
-- engagement on hold. Returns each deleted version's bucket and stored path;
-- nothing returned means the bin is done.
create or replace function public.sweep_bin(p_limit integer default 500)
returns table (bucket text, storage_path text)
language plpgsql
set search_path = ''
as $$
declare
  days integer;
  today date := public.app_today();
  ids uuid[];
begin
  select o.bin_retention_days into days from public.organisations o order by o.created_at limit 1;
  if days is null or days < 1 then
    return;
  end if;
  ids := array(
    select v.id
      from public.file_versions v
      join public.files f on f.id = v.file_id
      join public.clients c on c.id = f.client_id
      left join public.engagements e on e.id = f.engagement_id
     where v.archived_at is not null and v.archived_at < now() - make_interval(days => days)
       and not v.on_hold and (v.retain_until is null or v.retain_until <= today)
       and not c.on_hold and not coalesce(e.on_hold, false)
     order by v.archived_at
     limit greatest(1, least(coalesce(p_limit, 500), 1000))
       for update of v skip locked);
  if cardinality(ids) = 0 then
    return;
  end if;
  -- No actor: the history reads this as the automatic clean-up.
  insert into public.document_events (record, document_id, family_id, file_name, action, detail)
  select case when f.engagement_id is null then 'client' else 'engagement' end, v.id, v.file_id, v.file_name, 'deleted',
         format('After %s days in the recycle bin', days)
    from public.file_versions v join public.files f on f.id = v.file_id
   where v.id = any(ids);
  return query
    select case when f.engagement_id is null then 'client-documents' else 'engagement-documents' end, v.storage_path
      from public.file_versions v join public.files f on f.id = v.file_id
     where v.id = any(ids);
  delete from public.file_versions v where v.id = any(ids);
end;
$$;
revoke execute on function public.sweep_bin(integer) from public, anon, authenticated;
grant execute on function public.sweep_bin(integer) to service_role;

-- One batch of what only grows: "opened" lines older than the organisation
-- keeps them (no other kind of history line is ever trimmed), sync log lines
-- older than 90 days (a sync client further behind starts again from a full
-- read), and rate-limit buckets nobody has touched for a day (a bucket left
-- that long is full again anyway). Returns how many of each went.
create or replace function public.trim_history(p_limit integer default 5000)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  months integer;
  batch integer := greatest(1, least(coalesce(p_limit, 5000), 20000));
  opened integer := 0;
  synced integer;
  buckets integer;
begin
  select o.opened_events_keep_months into months from public.organisations o order by o.created_at limit 1;
  if months is not null then
    with gone as (
      delete from public.document_events e
       where e.id in (select x.id from public.document_events x
                       where x.action = 'opened' and x.created_at < now() - make_interval(months => months)
                       limit batch)
      returning 1)
    select count(*) into opened from gone;
  end if;
  with gone as (
    delete from public.sync_log s
     where s.id in (select x.id from public.sync_log x where x.at < now() - interval '90 days' limit batch)
    returning 1)
  select count(*) into synced from gone;
  with gone as (
    delete from public.rate_limit_buckets b where b.updated_at < now() - interval '1 day' returning 1)
  select count(*) into buckets from gone;
  return jsonb_build_object('opened', opened, 'syncLog', synced, 'rateLimits', buckets);
end;
$$;
revoke execute on function public.trim_history(integer) from public, anon, authenticated;
grant execute on function public.trim_history(integer) to service_role;
