-- A bulk upload's check that died three times is failed inside claim_job, in SQL, so nothing settled
-- its files: they stayed "still being checked" until fifteen minutes had passed and something called
-- the worker again, which with no job waiting was the nightly clean-up. Now a version named only by a
-- job that has ended is settled at once (the worker run that failed the job settles it as it finishes),
-- and the worker is called every minute while any version is still to be checked, so one whose job was
-- never queued is settled after the fifteen minutes too.
create or replace function public.refuse_unchecked_uploads(p_note text, p_limit integer default 200)
returns table (version_id uuid, family_id uuid, name text, path text, record text)
language sql
set search_path = ''
as $$
  with stuck as (
    select v.id
      from public.file_versions v
     where v.inspection = 'pending'
       and (v.created_at < now() - interval '15 minutes'
            or exists (select 1 from public.jobs j
                        where j.kind = 'inspect_uploads' and j.state not in ('queued', 'running')
                          and j.payload -> 'versionIds' ? v.id::text))
       and not exists (select 1 from public.jobs j
                        where j.kind = 'inspect_uploads' and j.state in ('queued', 'running')
                          and j.payload -> 'versionIds' ? v.id::text)
     order by v.created_at
     limit greatest(1, least(coalesce(p_limit, 200), 1000))
       for update of v skip locked
  ),
  settled as (
    update public.file_versions v
       set inspection = 'refused', inspection_note = p_note
      from stuck s
     where v.id = s.id
    returning v.id, v.file_id, v.file_name, v.storage_path
  )
  select s.id, s.file_id, s.file_name, s.storage_path, case when f.engagement_id is null then 'client' else 'engagement' end
    from settled s join public.files f on f.id = s.file_id
$$;
revoke execute on function public.refuse_unchecked_uploads(text, integer) from public, anon, authenticated;
grant execute on function public.refuse_unchecked_uploads(text, integer) to service_role;

-- Scheduling under the same name replaces the job.
select cron.schedule(
  'job-worker',
  '* * * * *',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/job_worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  )
   where exists (select 1 from public.jobs where state in ('queued', 'running'))
      or exists (select 1 from public.file_versions where inspection = 'pending');
  $job$
);
