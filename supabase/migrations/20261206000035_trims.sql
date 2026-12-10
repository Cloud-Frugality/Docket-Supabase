-- More of what only grows is trimmed each night: upload addresses never filed (a day), where deleted files
-- sat (a week, which is longer than alerts look back), finished background jobs (30 days; the app lists a
-- week of them) and the scheduler's own record of each run (a week; the job worker alone adds 1,440 a day).

-- trim_history as 20261129000053 left it, with three more tables.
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
  grants integer;
  gone_files integer;
  old_jobs integer;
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
  with gone as (
    delete from public.upload_grants g where g.at < now() - interval '1 day' returning 1)
  select count(*) into grants from gone;
  with gone as (
    delete from public.deleted_files d where d.at < now() - interval '7 days' returning 1)
  select count(*) into gone_files from gone;
  with gone as (
    delete from public.jobs j
     where j.state in ('done', 'failed', 'cancelled') and coalesce(j.finished_at, j.updated_at) < now() - interval '30 days'
    returning 1)
  select count(*) into old_jobs from gone;
  return jsonb_build_object('opened', opened, 'syncLog', synced, 'rateLimits', buckets,
                            'uploadGrants', grants, 'deletedFiles', gone_files, 'jobs', old_jobs);
end;
$$;
revoke execute on function public.trim_history(integer) from public, anon, authenticated;
grant execute on function public.trim_history(integer) to service_role;

-- The scheduler's record is its own table, which only the database's owner may clear, so it has a job of
-- its own. Scheduling under the same name replaces the job, so this can run again.
select cron.schedule(
  'trim-cron-history',
  '45 1 * * *',
  $job$delete from cron.job_run_details where end_time < now() - interval '7 days';$job$
);
