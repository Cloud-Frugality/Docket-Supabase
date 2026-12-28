-- Background jobs take turns. claim_job handed out the oldest job by when it was made, and a job that ran out
-- of time went back with that same age, so one big job (or a pile of them from one person) was claimed first
-- every minute and every job behind it waited. Now the job worked on longest ago goes first: a job's
-- updated_at moves on each time it is claimed, saves its progress or goes back in the queue, so a new job
-- waits for one turn at most, and the worker gives each a few seconds before the next (workQueue). With
-- nothing else waiting, a job carries on as before.
create index if not exists jobs_waiting_turn on public.jobs (updated_at) where state in ('queued', 'running');

create or replace function public.claim_job()
returns setof public.jobs
language sql
set search_path = ''
as $$
  update public.jobs j
     set state = 'failed', attempts = j.attempts + 1, finished_at = now(), updated_at = now(),
         error = coalesce(j.error, 'The work stopped part way three times in a row.')
   where j.state = 'running' and j.updated_at < now() - interval '3 minutes' and j.attempts >= 2;

  update public.jobs j
     set state = 'running', started_at = coalesce(j.started_at, now()), updated_at = now(),
         -- Still marked running, it was abandoned: that is a failed try.
         attempts = j.attempts + case when j.state = 'running' then 1 else 0 end
   where j.id = (select w.id
                   from public.jobs w
                  where w.state = 'queued' or (w.state = 'running' and w.updated_at < now() - interval '3 minutes')
                  order by w.updated_at, w.created_at
                  limit 1
                    for update skip locked)
  returning j.*
$$;
revoke execute on function public.claim_job() from public, anon, authenticated;
grant execute on function public.claim_job() to service_role;
