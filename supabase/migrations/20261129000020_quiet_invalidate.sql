-- Realtime only keeps its daily message partitions going while someone is connected
-- to it. Nothing listens yet, so every change tried to announce itself, failed and
-- left a warning in the log. The announcement is now sent only when today's
-- partition is there: it starts by itself the day an app subscribes.

create or replace function public.notify_invalidate()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is not null then
    perform realtime.send(jsonb_build_object('table', tg_table_name), 'change', 'app:invalidate', true);
  end if;
  return null;
end;
$$;
revoke execute on function public.notify_invalidate() from public, anon, authenticated;
