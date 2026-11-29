-- Background jobs: work too big for one request (deleting a client with
-- thousands of files, a batch over hundreds of them, checking a bulk upload)
-- is written here and worked off a chunk at a time by the job_worker function,
-- which the database calls every minute while a job waits. The app reads a
-- job's progress through document_administration; nothing reads the table
-- directly, so it has no policies.

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('delete_client', 'batch', 'inspect_uploads')),
  team_id uuid references public.teams (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed', 'cancelled')),
  progress_done integer not null default 0,
  progress_total integer not null default 0,
  -- What to do, as the request that made the job gave it.
  payload jsonb not null default '{}'::jsonb,
  -- What came of it, for the person who asked.
  result jsonb not null default '{}'::jsonb,
  error text,
  -- Chunks that have failed in a row; the third fails the job.
  attempts integer not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.jobs enable row level security;

create index jobs_waiting on public.jobs (created_at) where state in ('queued', 'running');
create index jobs_created_by on public.jobs (created_by, created_at desc);
create index jobs_team on public.jobs (team_id);

-- The next job to work on: the oldest one waiting, or one whose worker went
-- quiet (a chunk never takes minutes, so three without a word means it died).
-- Two workers at once each get a different job.
create or replace function public.claim_job()
returns setof public.jobs
language sql
set search_path = ''
as $$
  update public.jobs j
     set state = 'running', started_at = coalesce(j.started_at, now()), updated_at = now()
   where j.id = (select w.id
                   from public.jobs w
                  where w.state = 'queued' or (w.state = 'running' and w.updated_at < now() - interval '3 minutes')
                  order by w.created_at
                  limit 1
                    for update skip locked)
  returning j.*
$$;
revoke execute on function public.claim_job() from public, anon, authenticated;
grant execute on function public.claim_job() to service_role;

-- What stands in the way of deleting a client, and how much there is to
-- delete, counted here so a client of any size is one read. "Today" is the
-- database's, the same day the delete guards read.
create or replace function public.client_delete_check(p_client uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'versions', count(*),
    'kept', count(*) filter (where v.on_hold or (v.retain_until is not null and v.retain_until > public.app_today())),
    'heldEngagements', (select count(*) from public.engagements e where e.client_id = p_client and e.on_hold))
    from public.file_versions v
    join public.files f on f.id = v.file_id
   where f.client_id = p_client
$$;
revoke execute on function public.client_delete_check(uuid) from public, anon, authenticated;
grant execute on function public.client_delete_check(uuid) to service_role;

-- Deletes some of a client's files (its engagements' too), every version with
-- them, and says where their stored objects are, by bucket, so the caller can
-- remove them. One value rather than rows, so a file with many versions is
-- never cut short by the API's row limit. Called until both lists come back
-- empty; then the client itself can go. A held or retained file stops it, as
-- it stops any delete.
create or replace function public.delete_client_files(p_client uuid, p_limit integer default 300)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  ids uuid[];
  paths jsonb;
begin
  ids := array(select f.id from public.files f where f.client_id = p_client
                limit greatest(1, least(coalesce(p_limit, 300), 1000)) for update skip locked);
  select jsonb_build_object(
           'client-documents', coalesce(jsonb_agg(v.storage_path) filter (where f.engagement_id is null), '[]'::jsonb),
           'engagement-documents', coalesce(jsonb_agg(v.storage_path) filter (where f.engagement_id is not null), '[]'::jsonb))
    into paths
    from public.file_versions v join public.files f on f.id = v.file_id
   where f.id = any(ids);
  delete from public.files f where f.id = any(ids);
  return paths;
end;
$$;
revoke execute on function public.delete_client_files(uuid, integer) from public, anon, authenticated;
grant execute on function public.delete_client_files(uuid, integer) to service_role;

-- Every minute, and only while a job waits, the database calls the worker.
-- It uses the same two Vault secrets as the nightly sweep ('project_url' and
-- 'cron_secret'); without them the call fails and jobs stay queued.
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
   where exists (select 1 from public.jobs where state in ('queued', 'running'));
  $job$
);
