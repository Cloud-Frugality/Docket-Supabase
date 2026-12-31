-- How much the organisation stores and downloads, what it may store, and the extra storage its admins have
-- agreed to pay for. The allowance itself is worked out in the functions (_shared/storage-rules.ts).

-- Set by Docket's directory: gigabytes for each person (null: Docket gives no allowance, as on the client's own
-- Supabase) and Docket's own adjustment, in gigabytes, up or down.
alter table public.organisations
  add column storage_per_person_gb integer check (storage_per_person_gb is null or storage_per_person_gb >= 0),
  add column storage_adjust_gb integer not null default 0,
  -- Set by the organisation's global admins: extra storage, off until they turn it on, up to a maximum.
  add column storage_extra_on boolean not null default false,
  add column storage_extra_max_gb integer not null default 0 check (storage_extra_max_gb >= 0),
  add column storage_extra_by uuid references public.profiles (id) on delete set null,
  add column storage_extra_at timestamptz,
  -- When it first went over its limit; uploads stop 14 days after, until there is room.
  add column storage_full_since timestamptz,
  -- The last level its admins were emailed about.
  add column storage_noticed text;

-- The bytes every stored version holds, kept as versions come and go so an upload needn't add them all up.
-- A version refused on inspection has had its object removed, so it doesn't count. The nightly count puts it
-- right if it ever drifts.
create table public.storage_total (
  id boolean primary key default true check (id),
  bytes bigint not null default 0
);
alter table public.storage_total enable row level security;
insert into public.storage_total (bytes)
select coalesce(sum(size_bytes), 0) from public.file_versions where inspection is distinct from 'refused';

create or replace function private.count_storage()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  delta bigint := 0;
begin
  if tg_op <> 'DELETE' and new.inspection is distinct from 'refused' then delta := delta + coalesce(new.size_bytes, 0); end if;
  if tg_op <> 'INSERT' and old.inspection is distinct from 'refused' then delta := delta - coalesce(old.size_bytes, 0); end if;
  if delta <> 0 then
    update public.storage_total set bytes = bytes + delta where id;
  end if;
  return null;
end
$$;

create trigger count_storage
after insert or delete or update of size_bytes, inspection on public.file_versions
for each row execute function private.count_storage();

-- One row a day (UTC, as Supabase bills): what was stored, what storage itself held, how many people were active,
-- and the allowance and extra storage then.
create table public.usage_days (
  day date primary key,
  stored_bytes bigint not null,
  objects_bytes bigint,
  people integer not null,
  allowance_bytes bigint,
  extra_on boolean not null default false,
  extra_max_gb integer not null default 0
);
alter table public.usage_days enable row level security;

-- Download links given out, by day and what they were for, with the size of what they lead to.
create table public.download_days (
  day date not null,
  purpose text not null,
  files integer not null default 0,
  bytes bigint not null default 0,
  primary key (day, purpose)
);
alter table public.download_days enable row level security;

create or replace function public.count_download(p_purpose text, p_bytes bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.download_days (day, purpose, files, bytes)
  values ((now() at time zone 'utc')::date, p_purpose, 1, greatest(coalesce(p_bytes, 0), 0))
  on conflict (day, purpose) do update
    set files = public.download_days.files + 1, bytes = public.download_days.bytes + excluded.bytes;
$$;

-- People who count towards the allowance: active and not past their end date.
create or replace function private.active_people()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from public.profiles p
   where p.status = 'active' and (p.expires_at is null or p.expires_at >= public.app_today());
$$;

-- What the functions need to say where storage stands. People are the most counted on any of the last 30 days,
-- so someone who leaves keeps their share that long.
create or replace function public.storage_facts()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'used', (select bytes from public.storage_total where id),
    'people', greatest(private.active_people(),
      coalesce((select max(people) from public.usage_days where day > (now() at time zone 'utc')::date - 30), 0)),
    'perPersonGb', o.storage_per_person_gb,
    'adjustGb', o.storage_adjust_gb,
    'extraOn', o.storage_extra_on,
    'extraMaxGb', o.storage_extra_max_gb,
    'extraBy', o.storage_extra_by,
    'extraAt', o.storage_extra_at,
    'fullSince', o.storage_full_since,
    'noticed', o.storage_noticed)
  from public.organisations o
  order by o.created_at
  limit 1;
$$;

-- The first upload over the limit starts the grace period; one already started stays.
create or replace function public.start_storage_grace()
returns void
language sql
security definer
set search_path = ''
as $$
  update public.organisations set storage_full_since = now() where storage_full_since is null;
$$;

-- Tonight's row: every stored version counted again (the running total is put right if it drifted), what the
-- document buckets really hold, and how many people are active. The total is locked first, so an upload filed
-- while it counts adds itself after, not twice.
create or replace function public.record_usage_day()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  kept bigint;
  counted bigint;
  held bigint;
  today date := (now() at time zone 'utc')::date;
begin
  select bytes into kept from public.storage_total where id for update;
  select coalesce(sum(size_bytes), 0) into counted from public.file_versions where inspection is distinct from 'refused';
  update public.storage_total set bytes = counted where id;
  select coalesce(sum((metadata ->> 'size')::bigint), 0) into held
    from storage.objects where bucket_id in ('client-documents', 'engagement-documents');
  insert into public.usage_days (day, stored_bytes, objects_bytes, people)
  values (today, counted, held, private.active_people())
  on conflict (day) do update
    set stored_bytes = excluded.stored_bytes, objects_bytes = excluded.objects_bytes, people = excluded.people;
  return jsonb_build_object('kept', kept, 'counted', counted, 'held', held);
end
$$;

-- What the stored bytes are: current versions, older versions and the Recycle Bin, and the ten clients holding most.
create or replace function public.storage_breakdown()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with versions as (
    select v.size_bytes, v.archived_at, v.id = f.latest_version_id as latest,
           coalesce(f.client_id, e.client_id) as client_id
      from public.file_versions v
      join public.files f on f.id = v.file_id
      left join public.engagements e on e.id = f.engagement_id
     where v.inspection is distinct from 'refused'
  )
  select jsonb_build_object(
    'current', coalesce((select sum(size_bytes) from versions where archived_at is null and latest), 0),
    'older', coalesce((select sum(size_bytes) from versions where archived_at is null and not latest), 0),
    'bin', coalesce((select sum(size_bytes) from versions where archived_at is not null), 0),
    'clients', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.client_id, 'name', c.name, 'bytes', t.bytes) order by t.bytes desc)
        from (select client_id, sum(size_bytes) as bytes from versions where client_id is not null
               group by client_id order by bytes desc limit 10) t
        join public.clients c on c.id = t.client_id), '[]'::jsonb));
$$;

-- The last p_days days of use, for Settings and for Docket's directory: the day's row and its downloads.
create or replace function public.usage_report(p_days integer)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', u.day, 'stored', u.stored_bytes, 'objects', u.objects_bytes,
               'people', u.people, 'allowance', u.allowance_bytes, 'extraOn', u.extra_on, 'extraMaxGb', u.extra_max_gb) order by u.day)
        from public.usage_days u
       where u.day > (now() at time zone 'utc')::date - least(greatest(p_days, 1), 400)), '[]'::jsonb),
    'downloads', coalesce((
      select jsonb_agg(jsonb_build_object('day', d.day, 'purpose', d.purpose, 'files', d.files, 'bytes', d.bytes) order by d.day, d.purpose)
        from public.download_days d
       where d.day > (now() at time zone 'utc')::date - least(greatest(p_days, 1), 400)), '[]'::jsonb));
$$;

-- Who is emailed about storage: the global admins (Users & Access Roles written at All), active.
create or replace function public.storage_admins()
returns table (email text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.email from public.profiles p
   where p.status = 'active' and p.email is not null
     and coalesce((select l.write_level >= 2 from public.caller_permission_levels(p.id, 'Users & Access Roles') l), false);
$$;

revoke execute on function public.count_download(text, bigint), public.storage_facts(), public.start_storage_grace(),
  public.record_usage_day(), public.storage_breakdown(), public.usage_report(integer), public.storage_admins()
  from public, anon, authenticated;
grant execute on function public.count_download(text, bigint), public.storage_facts(), public.start_storage_grace(),
  public.record_usage_day(), public.storage_breakdown(), public.usage_report(integer), public.storage_admins()
  to service_role;
revoke execute on function private.count_storage(), private.active_people() from public, anon, authenticated;
revoke all on table public.storage_total, public.usage_days, public.download_days from anon, authenticated;
