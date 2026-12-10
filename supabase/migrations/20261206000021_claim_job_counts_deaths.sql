-- A job whose worker died (out of memory, out of time) was taken again three minutes later with nothing
-- counted, so one that killed its worker every time was tried for ever, and being the oldest it kept every
-- job behind it waiting. Taking an abandoned job now counts as a failed try, and one abandoned after two
-- failed tries in a row is failed instead, as a chunk that throws three times is.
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
                  order by w.created_at
                  limit 1
                    for update skip locked)
  returning j.*
$$;
revoke execute on function public.claim_job() from public, anon, authenticated;
grant execute on function public.claim_job() to service_role;
