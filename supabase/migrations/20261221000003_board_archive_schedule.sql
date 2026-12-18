-- Finished cards are archived on a schedule: every hour the database runs archive_done_cards, which
-- archives the cards that have sat in a board's Done column for as many days as that board says. It is all
-- in the database, so there is no function to call and no secret to set.

create extension if not exists pg_cron;

-- Scheduling under the same name replaces the job, so this can run again.
select cron.schedule(
  'board-archive-done',
  '20 * * * *',
  $job$select public.archive_done_cards();$job$
);
