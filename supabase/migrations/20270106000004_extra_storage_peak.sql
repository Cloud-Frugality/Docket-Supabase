-- The most extra storage switched on since the night's count. A day is billed for the most that was in force
-- during it, so turning extra storage on to upload and off again before the count still pays for it.
alter table public.organisations add column storage_extra_peak_gb integer not null default 0;
update public.organisations set storage_extra_peak_gb = case when storage_extra_on then storage_extra_max_gb else 0 end
 where storage_extra_peak_gb = 0;

-- Saving extra storage raises the peak; it never lowers it.
create or replace function public.note_extra_peak(p_gb integer)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.organisations set storage_extra_peak_gb = greatest(storage_extra_peak_gb, coalesce(p_gb, 0)) where id is not null;
$$;

-- The night's count: the day is marked with the peak, then the peak starts again from what is on now. One
-- statement locks the row first, so a save made meanwhile counts towards one day or the next, never neither.
create or replace function public.take_extra_peak(p_day date)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  peak integer;
begin
  select greatest(o.storage_extra_peak_gb, case when o.storage_extra_on then o.storage_extra_max_gb else 0 end)
    into peak
    from public.organisations o
   order by o.created_at
   limit 1
     for update;
  peak := coalesce(peak, 0);
  update public.organisations
     set storage_extra_peak_gb = case when storage_extra_on then storage_extra_max_gb else 0 end
   where id is not null;
  update public.usage_days set extra_on = peak > 0, extra_max_gb = peak where day = p_day;
  return peak;
end
$$;

revoke execute on function public.note_extra_peak(integer), public.take_extra_peak(date) from public, anon, authenticated;
grant execute on function public.note_extra_peak(integer), public.take_extra_peak(date) to service_role;
