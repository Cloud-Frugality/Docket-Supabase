-- A file's category is kept by id. Files stored the category's name, so
-- renaming a category rewrote every file in it in one transaction. Now each
-- version (and its file's copy of the latest) points at the category's row, the
-- name is read by a join wherever it was read before, and a rename is one row.
-- Writes still name the category; insert_document finds its id.
--
-- The old name columns are kept as document_type_old, no longer read or
-- written, until this is proven; a later migration drops them.

alter table public.file_versions add column category_id uuid references public.document_categories (id) on delete restrict;
alter table public.files add column category_id uuid references public.document_categories (id) on delete restrict;

-- A name no category has (one deleted since, or never listed) gets a category
-- of its own, switched off, so the file keeps its name and nothing new is
-- filed under it. "Other" is what an upload without details is filed as, so it
-- always exists.
insert into public.document_categories (organisation_id, name, is_active, sort_order)
select (select o.id from public.organisations o order by o.created_at limit 1), n.name, n.name = 'Other',
       (select coalesce(max(c.sort_order), 0) from public.document_categories c) + row_number() over (order by n.name)
  from (select distinct coalesce(nullif(trim(v.document_type), ''), 'Other') as name from public.file_versions v
        union select 'Other') n
 where not exists (select 1 from public.document_categories c where lower(c.name) = lower(n.name));

-- Filled with the triggers off: nothing a sync client or a list shows has changed.
alter table public.file_versions disable trigger user;
update public.file_versions v
   set category_id = c.id
  from public.document_categories c
 where lower(c.name) = lower(coalesce(nullif(trim(v.document_type), ''), 'Other'));
alter table public.file_versions enable trigger user;
alter table public.files disable trigger user;
update public.files f
   set category_id = c.id
  from public.document_categories c
 where lower(c.name) = lower(coalesce(nullif(trim(f.document_type), ''), 'Other'));
alter table public.files enable trigger user;

-- A file's copy is filled when its first version is filed, so only a version must have one.
alter table public.file_versions alter column category_id set not null;
create index file_versions_category on public.file_versions (category_id);
create index files_category on public.files (category_id);

drop index public.file_versions_document_type;
alter table public.file_versions rename column document_type to document_type_old;
alter table public.file_versions alter column document_type_old drop not null, alter column document_type_old drop default;
alter table public.files rename column document_type to document_type_old;
alter table public.files alter column document_type_old drop not null, alter column document_type_old drop default;

-- ---------------------------------------------------------------- the copy of the latest version

create or replace function private.refresh_files(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with latest as (
    select distinct on (v.file_id) v.*
      from public.file_versions v
     where v.file_id = any(p_ids)
     order by v.file_id, (v.archived_at is null) desc, v.version desc
  ),
  counted as (
    select v.file_id, count(*) filter (where v.archived_at is null)::int as live, max(v.archived_at) as last_removed
      from public.file_versions v
     where v.file_id = any(p_ids)
     group by v.file_id
  ),
  shown as (
    select l.file_id,
           case when c.live > 0 then l.id end as latest_version_id, l.version, c.live as version_count, l.file_name, l.content_type,
           l.size_bytes, l.category_id, l.status, l.reference, l.effective_from, l.effective_to, l.note, l.approval_state,
           l.on_hold, l.retain_until, l.uploaded_by, l.created_at, l.updated_at,
           case when c.live = 0 then c.last_removed end as archived_at
      from latest l join counted c on c.file_id = l.file_id
  )
  update public.files f
     set latest_version_id = s.latest_version_id, version = s.version, version_count = s.version_count, file_name = s.file_name,
         content_type = s.content_type, size_bytes = s.size_bytes, category_id = s.category_id, status = s.status,
         reference = s.reference, effective_from = s.effective_from, effective_to = s.effective_to, note = s.note,
         approval_state = s.approval_state, on_hold = s.on_hold, retain_until = s.retain_until,
         version_uploaded_by = s.uploaded_by, version_created_at = s.created_at, updated_at = s.updated_at, archived_at = s.archived_at
    from shown s
   where f.id = s.file_id
     and (f.latest_version_id, f.version, f.version_count, f.file_name, f.content_type, f.size_bytes, f.category_id, f.status,
          f.reference, f.effective_from, f.effective_to, f.note, f.approval_state, f.on_hold, f.retain_until,
          f.version_uploaded_by, f.version_created_at, f.updated_at, f.archived_at)
         is distinct from
         (s.latest_version_id, s.version, s.version_count, s.file_name, s.content_type, s.size_bytes, s.category_id, s.status,
          s.reference, s.effective_from, s.effective_to, s.note, s.approval_state, s.on_hold, s.retain_until,
          s.uploaded_by, s.created_at, s.updated_at, s.archived_at);

  -- A file whose last version was deleted goes with it.
  delete from public.files f
   where f.id = any(p_ids)
     and not exists (select 1 from public.file_versions v where v.file_id = f.id);
end;
$$;

-- A file's sync line follows its category as it followed the name.
drop trigger log_sync_update on public.files;
create trigger log_sync_update after update of client_id, engagement_id, folder_id, restricted, access_by_admin, latest_version_id,
  version, version_count, file_name, content_type, size_bytes, category_id, status, reference, effective_from, effective_to, note,
  approval_state, on_hold, retain_until, updated_at, archived_at on public.files
  for each row execute function public.log_sync();

-- ---------------------------------------------------------------- the register

-- document_type is still the category's name, now read from its row. category_id is new, at the end.
create or replace view public.document_register
with (security_invoker = true)
as
select case when f.engagement_id is null then 'client' else 'engagement' end as record,
       v.id,
       coalesce(f.engagement_id, f.client_id) as record_id,
       f.client_id,
       coalesce(e.name, c.name) as record_name,
       t.name as work_type,
       f.team_id,
       coalesce(e.archived_at, c.archived_at) as record_archived_at,
       v.file_name, v.content_type, v.size_bytes, v.uploaded_by, v.created_at, dc.name as document_type, v.status, v.reference,
       v.effective_from, v.effective_to, v.note,
       f.id as family_id,
       v.version, v.archived_at, v.archived_by, v.updated_at, v.updated_by,
       v.approval_state, v.submitted_by, v.submitted_at, v.decided_by, v.decided_for, v.decided_at,
       v.decision_comment, v.on_hold, v.retain_until, f.folder_id, v.custom, f.restricted,
       c.name as client_name,
       v.id = f.latest_version_id as is_latest,
       f.version_count::bigint as version_count,
       p.full_name as uploaded_by_name,
       f.uploaded_by as file_uploaded_by,
       f.engagement_id,
       f.access_by_admin,
       v.decided_for_group,
       f.path,
       f.lock_root,
       v.category_id
  from public.file_versions v
  join public.files f on f.id = v.file_id
  join public.clients c on c.id = f.client_id
  join public.document_categories dc on dc.id = v.category_id
  left join public.engagements e on e.id = f.engagement_id
  left join public.engagement_types t on t.id = e.engagement_type_id
  left join public.profiles p on p.id = v.uploaded_by;

-- ---------------------------------------------------------------- writes

create or replace function public.insert_document(p_record text, p_record_id uuid, p_folder uuid, p_family uuid, p_row jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  file uuid := p_family;
  version_id uuid;
  category uuid;
begin
  if p_record not in ('client', 'engagement') then
    raise exception 'Invalid record.';
  end if;
  -- The category arrives by name, as the app sends it, and is kept by id.
  select c.id into category from public.document_categories c where c.name = coalesce(p_row ->> 'document_type', 'Other');
  if category is null then
    raise exception 'Unknown document category.';
  end if;
  if file is null then
    insert into public.files (id, client_id, engagement_id, folder_id, uploaded_by, file_name)
    values (gen_random_uuid(),
            case when p_record = 'client' then p_record_id else (select e.client_id from public.engagements e where e.id = p_record_id) end,
            case when p_record = 'engagement' then p_record_id end,
            p_folder, (p_row ->> 'uploaded_by')::uuid, p_row ->> 'file_name')
    returning id into file;
  end if;
  -- One above the highest version, removed ones included, so a number is never reused.
  insert into public.file_versions (file_id, version, file_name, content_type, size_bytes, storage_path, uploaded_by, category_id, status,
                                    reference, effective_from, effective_to, note, custom)
  values (file,
          (select coalesce(max(v.version), 0) + 1 from public.file_versions v where v.file_id = file),
          p_row ->> 'file_name', p_row ->> 'content_type', (p_row ->> 'size_bytes')::bigint, p_row ->> 'storage_path',
          (p_row ->> 'uploaded_by')::uuid, category, coalesce(p_row ->> 'status', 'Final'),
          p_row ->> 'reference', (p_row ->> 'effective_from')::date, (p_row ->> 'effective_to')::date, p_row ->> 'note',
          coalesce(p_row -> 'custom', '{}'::jsonb))
  returning id into version_id;
  return jsonb_build_object('id', version_id, 'family_id', file);
end;
$$;

-- A rename is the category's own row now; no file is touched.
create or replace function public.update_document_category(p_category_id uuid, p_name text, p_code text, p_is_active boolean, p_is_binding boolean, p_actor uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with saved as (
    update public.document_categories
       set name = p_name, code = p_code, is_active = p_is_active, is_binding = p_is_binding,
           updated_at = now(), updated_by = p_actor
     where id = p_category_id
    returning 1
  )
  select exists (select 1 from saved)
$$;

-- ---------------------------------------------------------------- the lists

create or replace function private.document_where(p jsonb)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  removed boolean := coalesce((p ->> 'removed')::boolean, false);
  a text := case when removed then 'v' else 'f' end;
  created text := case when removed then 'v.archived_at' else 'f.version_created_at' end;
  uploader text := case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end;
  today date := coalesce((p ->> 'today')::date, current_date);
  zone text := coalesce(nullif(p ->> 'timeZone', ''), 'UTC');
  search text := coalesce(p ->> 'search', '');
  pattern text;
  parts text[] := array[]::text[];
  list text[];
  answers text := case when removed then 'v.custom' else '(select x.custom from public.file_versions x where x.id = f.latest_version_id)' end;
  field jsonb;
begin
  parts := parts || case when removed then 'v.archived_at is not null' else 'f.archived_at is null' end;
  parts := parts || 'private.sees($1, f.team_id, f.path, f.lock_root, f.uploaded_by)'::text;
  -- At Own, the files they started and what they are added to or shared. The bin is their own removals.
  if not removed and coalesce((p ->> 'own')::boolean, false) then
    parts := parts || '(f.uploaded_by = ($1).user_id or f.path && (($1).added_ids || ($1).shared_ids))'::text;
  end if;
  if removed and p ->> 'uploader' is not null then
    parts := parts || format('v.uploaded_by = %L::uuid', p ->> 'uploader');
  end if;
  -- Shared with Me spans every team; everything else is one team when asked.
  if coalesce((p ->> 'shared')::boolean, false) then
    parts := parts || 'f.path && (($1).added_ids || ($1).shared_ids)'::text;
  elsif p ->> 'teamId' is not null then
    parts := parts || format('f.team_id = %L::uuid', p ->> 'teamId');
  end if;

  list := array(select jsonb_array_elements_text(coalesce(p -> 'records', '[]')));
  if 'client' = any(list) and not 'engagement' = any(list) then parts := parts || 'f.engagement_id is null'::text; end if;
  if 'engagement' = any(list) and not 'client' = any(list) then parts := parts || 'f.engagement_id is not null'::text; end if;
  if jsonb_array_length(coalesce(p -> 'types', '[]')) > 0 then
    -- Named by the category's name, found by its id.
    parts := parts || format('%s.category_id = any(%L::uuid[])', a,
                             array(select c.id from public.document_categories c where c.name in (select jsonb_array_elements_text(p -> 'types'))));
  end if;
  if jsonb_array_length(coalesce(p -> 'statuses', '[]')) > 0 then
    parts := parts || format('%s.status = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'statuses')));
  end if;
  if jsonb_array_length(coalesce(p -> 'approvalStates', '[]')) > 0 then
    parts := parts || format('%s.approval_state = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'approvalStates')));
  end if;
  -- Kept: on hold, or still inside its retention. Due: its retention has run out and nothing holds it.
  if coalesce((p ->> 'kept')::boolean, false) then
    parts := parts || format('(%1$s.on_hold or %1$s.retain_until > %2$L::date)', a, today);
  end if;
  if coalesce((p ->> 'due')::boolean, false) then
    parts := parts || format('(%1$s.retain_until is not null and %1$s.retain_until <= %2$L::date and not %1$s.on_hold)', a, today);
  end if;
  if jsonb_array_length(coalesce(p -> 'clientIds', '[]')) > 0 then
    parts := parts || format('f.client_id = any(%L::uuid[])', array(select jsonb_array_elements_text(p -> 'clientIds')));
  end if;
  if jsonb_array_length(coalesce(p -> 'recordIds', '[]')) > 0 then
    -- A record is an engagement, or a client's own files: written so each reads its index.
    parts := parts || format('(f.engagement_id = any(%1$L::uuid[]) or (f.engagement_id is null and f.client_id = any(%1$L::uuid[])))',
                             array(select jsonb_array_elements_text(p -> 'recordIds')));
  end if;
  if p ->> 'folderId' is not null then
    -- With `under`, the folder and every folder inside it: its id is on their paths.
    parts := parts || case when coalesce((p ->> 'under')::boolean, false)
                           then format('f.path @> array[%L::uuid]', p ->> 'folderId')
                           else format('f.folder_id = %L::uuid', p ->> 'folderId') end;
  elsif coalesce((p ->> 'direct')::boolean, false) then
    parts := parts || 'f.folder_id is null'::text;
  end if;
  if jsonb_array_length(coalesce(p -> 'workTypes', '[]')) > 0 then
    parts := parts || format('f.engagement_id in (select e.id from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where t.name = any(%L::text[]))',
                             array(select jsonb_array_elements_text(p -> 'workTypes')));
  end if;
  if jsonb_array_length(coalesce(p -> 'uploaderIds', '[]')) > 0 then
    parts := parts || format('%s = any(%L::uuid[])', uploader, array(select jsonb_array_elements_text(p -> 'uploaderIds')));
  end if;
  if jsonb_array_length(coalesce(p -> 'removedByIds', '[]')) > 0 then
    -- Only a removed version has a remover.
    parts := parts || case when removed then format('v.archived_by = any(%L::uuid[])', array(select jsonb_array_elements_text(p -> 'removedByIds')))
                           else 'false' end;
  end if;

  -- Free text over the name, the reference, the note and whose it is. Three
  -- letters or more is found anywhere (the trigram indexes); fewer, at the start.
  if search <> '' then
    pattern := replace(replace(search, '\', '\\'), '_', '\_');
    pattern := case when char_length(search) >= 3 then '%' || pattern || '%' else pattern || '%' end;
    parts := parts || format(
      '(%1$s.file_name ilike %2$L or %1$s.reference ilike %2$L or %1$s.note ilike %2$L'
      || ' or f.client_id in (select x.id from public.clients x where x.name ilike %2$L)'
      || ' or f.engagement_id in (select x.id from public.engagements x where x.name ilike %2$L))', a, pattern);
  end if;
  if coalesce(p ->> 'nameContains', '') <> '' then
    parts := parts || format('%s.file_name ilike %L', a, '%' || replace(replace(p ->> 'nameContains', '\', '\\'), '_', '\_') || '%');
  end if;
  -- Days are the organisation's.
  if jsonb_array_length(coalesce(p -> 'createdOn', '[]')) > 0 then
    parts := parts || format('(%s at time zone %L)::date = any(%L::date[])', created, zone, array(select jsonb_array_elements_text(p -> 'createdOn')));
  end if;
  -- In force: signed paper whose window covers today. Expiring ends within 60
  -- days; expired has ended.
  if coalesce(p ->> 'effective', '') <> '' then
    parts := parts || format('%s.status = %L', a, 'Signed');
    parts := parts || case p ->> 'effective'
      when 'in_force' then format('(%1$s.effective_from is null or %1$s.effective_from <= %2$L::date) and (%1$s.effective_to is null or %1$s.effective_to >= %2$L::date)', a, today)
      when 'expiring' then format('%1$s.effective_to >= %2$L::date and %1$s.effective_to <= %3$L::date', a, today, today + 60)
      when 'expired' then format('%1$s.effective_to < %2$L::date', a, today)
      else 'true' end;
  end if;
  -- Answers to a category's fields: each key named is one more condition.
  for field in select jsonb_array_elements(coalesce(p -> 'custom', '[]')) loop
    parts := parts || format('(%s ->> %L) = any(%L::text[])', answers, field ->> 'key',
                             array(select jsonb_array_elements_text(coalesce(field -> 'values', '[]'))));
  end loop;
  return array_to_string(parts, ' and ');
end;
$$;

create or replace function public.list_documents(
  p_user uuid,
  p_args jsonb,
  p_sort text default null,
  p_ascending boolean default true,
  p_offset integer default 0,
  p_limit integer default 24,
  p_cursor text default null
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  c private.access_context := private.access_context(p_user);
  removed boolean := coalesce((p_args ->> 'removed')::boolean, false);
  from_part text := private.document_from(p_args);
  where_part text := private.document_where(p_args);
  -- The sort column as SQL, its type, and the id that settles ties.
  key_sql text;
  key_type text;
  tie text := case when removed then 'v.id' else 'f.latest_version_id' end;
  descending boolean;
  after jsonb;
  keyset text := 'true';
  ids uuid[];
  last_key text;
  last_id uuid;
  more boolean;
  total integer;
  capped boolean := false;
  scope_kind text;
  scope_id uuid;
  scope_team uuid;
  rows jsonb;
begin
  p_limit := greatest(1, least(coalesce(p_limit, 24), 200));
  p_offset := greatest(0, coalesce(p_offset, 0));
  if p_sort is null then
    key_sql := case when removed then 'v.archived_at' else 'f.version_created_at' end;
    key_type := 'timestamptz';
    descending := true;
  else
    descending := not coalesce(p_ascending, true);
    select x.sql, x.type into key_sql, key_type from (values
      ('file_name', case when removed then 'v.file_name' else 'f.file_name' end, 'text'),
      ('document_type', format('(select dc.name from public.document_categories dc where dc.id = %s.category_id)', case when removed then 'v' else 'f' end), 'text'),
      ('status', case when removed then 'v.status' else 'f.status' end, 'text'),
      ('size_bytes', case when removed then 'v.size_bytes' else 'f.size_bytes' end, 'bigint'),
      ('created_at', case when removed then 'v.created_at' else 'f.version_created_at' end, 'timestamptz'),
      ('archived_at', 'v.archived_at', 'timestamptz'),
      ('work_type', '(select t.name from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where e.id = f.engagement_id)', 'text'),
      ('record_name', 'coalesce((select e.name from public.engagements e where e.id = f.engagement_id), (select x.name from public.clients x where x.id = f.client_id))', 'text'),
      ('uploaded_by_name', format('(select pr.full_name from public.profiles pr where pr.id = %s)', case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end), 'text')
    ) x (name, sql, type) where x.name = p_sort;
    if key_sql is null then
      raise exception 'Invalid sort.';
    end if;
  end if;

  -- A cursor carries the last row's sort value and id. Nulls sort last going
  -- up and first going down, as Postgres orders them.
  if p_cursor is not null and p_cursor <> '' then
    begin
      after := convert_from(decode(p_cursor, 'base64'), 'utf8')::jsonb;
    exception when others then
      raise exception 'Invalid cursor.';
    end;
    keyset := case
      when after ->> 'k' is null and not descending then format('(%1$s is null and %2$s > %3$L::uuid)', key_sql, tie, after ->> 'id')
      when after ->> 'k' is null then format('((%1$s is null and %2$s > %3$L::uuid) or %1$s is not null)', key_sql, tie, after ->> 'id')
      when not descending then format('(%1$s > %3$L::%4$s or (%1$s = %3$L::%4$s and %2$s > %5$L::uuid) or %1$s is null)', key_sql, tie, after ->> 'k', key_type, after ->> 'id')
      else format('(%1$s < %3$L::%4$s or (%1$s = %3$L::%4$s and %2$s > %5$L::uuid))', key_sql, tie, after ->> 'k', key_type, after ->> 'id') end;
    p_offset := 0;
  end if;

  -- The page, one more than asked to know whether another follows.
  execute format('select array(select %1$s from %2$s where %3$s and %4$s order by %5$s %6$s, %1$s offset %7$s limit %8$s)',
                 tie, from_part, where_part, keyset, key_sql, case when descending then 'desc' else 'asc' end, p_offset, p_limit + 1)
    using c, p_args into ids;
  ids := coalesce(ids, '{}');
  more := cardinality(ids) > p_limit;
  if more then
    ids := ids[1:p_limit];
  end if;

  -- The rows themselves, as the register has them, in page order.
  select coalesce(jsonb_agg(to_jsonb(r) order by array_position(ids, r.id)), '[]'::jsonb)
    into rows
    from public.document_register r
   where r.id = any(ids);

  -- The next page starts after the last row shown.
  if more then
    execute format('select (%s)::text from %s where %s and %s = %L::uuid', key_sql, from_part,
                   case when removed then 'v.id = ' || quote_literal(ids[p_limit]) || '::uuid' else 'f.id = (select x.file_id from public.file_versions x where x.id = ' || quote_literal(ids[p_limit]) || '::uuid)' end,
                   tie, ids[p_limit])
      into last_key;
    last_id := ids[p_limit];
  end if;

  -- The total. A whole team, client, record or folder with nothing else asked
  -- is its counter, for someone who sees all of it, plus the locked files they see.
  if not removed and p_cursor is null
     and not coalesce((p_args ->> 'own')::boolean, false) and not coalesce((p_args ->> 'shared')::boolean, false)
     and (select count(*) from jsonb_object_keys(p_args) k
           where k not in ('removed', 'own', 'shared', 'teamId', 'clientIds', 'recordIds', 'folderId', 'timeZone', 'today')
             and p_args -> k not in ('null'::jsonb, 'false'::jsonb, '[]'::jsonb, '""'::jsonb)) = 0
     and jsonb_array_length(coalesce(p_args -> 'clientIds', '[]')) <= 1 and jsonb_array_length(coalesce(p_args -> 'recordIds', '[]')) <= 1 then
    scope_kind := case when p_args ->> 'folderId' is not null then 'folder'
                       when jsonb_array_length(coalesce(p_args -> 'recordIds', '[]')) = 1 then 'record'
                       when jsonb_array_length(coalesce(p_args -> 'clientIds', '[]')) = 1 then 'client'
                       when p_args ->> 'teamId' is not null then 'team' end;
    -- Narrowed twice (a folder and a client, say) is left to the count below.
    if (p_args ->> 'folderId' is not null)::int + (jsonb_array_length(coalesce(p_args -> 'recordIds', '[]')) = 1)::int
       + (jsonb_array_length(coalesce(p_args -> 'clientIds', '[]')) = 1)::int > 1 then
      scope_kind := null;
    end if;
    scope_id := case scope_kind when 'folder' then (p_args ->> 'folderId')::uuid when 'record' then (p_args -> 'recordIds' ->> 0)::uuid
                                when 'client' then (p_args -> 'clientIds' ->> 0)::uuid when 'team' then (p_args ->> 'teamId')::uuid end;
    scope_team := case scope_kind
      when 'team' then scope_id
      when 'folder' then (select d.team_id from public.document_folders d where d.id = scope_id)
      when 'client' then (select x.team_id from public.clients x where x.id = scope_id)
      when 'record' then coalesce((select e.team_id from public.engagements e where e.id = scope_id), (select x.team_id from public.clients x where x.id = scope_id)) end;
    if scope_kind is not null and scope_team is not null
       and (p_args ->> 'teamId' is null or (p_args ->> 'teamId')::uuid = scope_team)
       and c.active and (c.global_admin or scope_team = any(c.team_ids)) then
      execute format('select coalesce((select n.files from public.file_counts n where n.kind = %L and n.id = %L::uuid), 0)'
                     || ' + (select count(*) from public.files f where f.team_id = %L::uuid and f.lock_root is not null and f.archived_at is null and %s)',
                     scope_kind, scope_id, scope_team, where_part)
        using c, p_args into total;
    end if;
  end if;
  if total is null then
    -- Counted from the start to the end of the page and up to 1,001 past it,
    -- so a page further on still shows that more follow.
    execute format('select count(*) from (select 1 from %s where %s and %s limit %s) x',
                   from_part, where_part, keyset, p_offset + 1001)
      using c, p_args into total;
    capped := total = p_offset + 1001;
  end if;

  return jsonb_build_object(
    'rows', rows,
    'total', total,
    'totalCapped', capped,
    'nextCursor', case when more then translate(encode(convert_to(jsonb_build_object('k', last_key, 'id', last_id)::text, 'utf8'), 'base64'), E'\n', '') end
  );
end;
$$;

create or replace function public.document_column_values(p_user uuid, p_args jsonb, p_column text, p_limit integer)
returns table (value text, label text, record text)
language plpgsql
stable
set search_path = ''
as $$
declare
  c private.access_context := private.access_context(p_user);
  removed boolean := coalesce((p_args ->> 'removed')::boolean, false);
  a text := case when removed then 'v' else 'f' end;
  shown text;
begin
  shown := case p_column
    when 'workType' then 'select t.name, t.name, null::text from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where e.id = f.engagement_id'
    when 'category' then format('select dc.name, dc.name, null::text from public.document_categories dc where dc.id = %1$s.category_id', a)
    when 'status' then format('select %1$s.status, %1$s.status, null::text', a)
    when 'filedOn' then 'select coalesce(f.engagement_id, f.client_id)::text, coalesce((select e.name from public.engagements e where e.id = f.engagement_id), (select x.name from public.clients x where x.id = f.client_id)), case when f.engagement_id is null then ''client'' else ''engagement'' end'
    when 'uploadedBy' then format('select %1$s::text, coalesce((select pr.full_name from public.profiles pr where pr.id = %1$s), ''Unknown''), null::text',
                                  case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end)
    when 'createdOn' then format('select d, d, null::text from (select to_char((%s at time zone %L)::date, ''YYYY-MM-DD'') as d) x',
                                 case when removed then 'v.archived_at' else 'f.version_created_at' end, coalesce(nullif(p_args ->> 'timeZone', ''), 'UTC'))
  end;
  -- custom:<key> is one field's answers, as document-list.ts checks the key.
  if p_column ~ '^custom:[a-z0-9-]{1,40}$' then
    shown := format('select y.value, y.value, null::text from (select %s ->> %L as value) y',
                    case when removed then 'v.custom' else '(select x.custom from public.file_versions x where x.id = f.latest_version_id)' end,
                    substr(p_column, 8));
  end if;
  if shown is null then
    raise exception 'Invalid column.';
  end if;
  return query execute format(
    'select s.value, min(s.label), s.record from %s, lateral (%s) s (value, label, record) where %s and s.value is not null and s.value <> '''''
    || ' group by s.value, s.record order by %s min(s.label), s.value limit %s',
    private.document_from(p_args), shown, private.document_where(p_args),
    -- Days read newest first; everything else by name.
    case when p_column = 'createdOn' then 's.value desc,' else '' end, greatest(1, least(coalesce(p_limit, 501), 1001)))
    using c, p_args;
end;
$$;

create or replace function public.document_facets(p_user uuid, p_args jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  c private.access_context := private.access_context(p_user);
  result jsonb;
begin
  execute format($q$
    with matching as (
      select f.client_id, coalesce(f.engagement_id, f.client_id) as record_id,
             case when f.engagement_id is null then 'client' else 'engagement' end as record,
             f.engagement_id, f.category_id, f.version_uploaded_by
        from %s where %s
    )
    select jsonb_build_object(
      'clients', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name) order by x.name)
                             from public.clients x where x.id in (select client_id from matching)), '[]'::jsonb),
      'types', coalesce((select jsonb_agg(dc.name order by dc.name) from public.document_categories dc where dc.id in (select category_id from matching)), '[]'::jsonb),
      'workTypes', coalesce((select jsonb_agg(t.name order by t.name) from public.engagement_types t
                              where t.id in (select e.engagement_type_id from public.engagements e where e.id in (select engagement_id from matching))), '[]'::jsonb),
      'uploaderIds', coalesce((select jsonb_agg(distinct version_uploaded_by) from matching where version_uploaded_by is not null), '[]'::jsonb),
      'clientCounts', coalesce((select jsonb_object_agg(client_id, n) from (select client_id, count(*) as n from matching group by client_id) y), '{}'::jsonb),
      'recordCounts', coalesce((select jsonb_object_agg(record || ':' || record_id, n) from (select record, record_id, count(*) as n from matching group by record, record_id) y), '{}'::jsonb)
    )$q$, private.document_from(p_args), private.document_where(p_args))
    using c, p_args into result;
  return result;
end;
$$;

create or replace function public.document_bin_tree(p_user uuid, p_args jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  c private.access_context := private.access_context(p_user);
  args jsonb := p_args || '{"removed": true}'::jsonb;
  result jsonb;
begin
  execute format($q$
    with matching as (
      select f.client_id, f.engagement_id, f.folder_id, v.category_id, v.archived_by,
             case when f.engagement_id is null then 'client' else 'engagement' end as record,
             coalesce(f.engagement_id, f.client_id) as record_id
        from %s where %s
    )
    select jsonb_build_object(
      'types', coalesce((select jsonb_agg(dc.name order by dc.name) from public.document_categories dc where dc.id in (select category_id from matching)), '[]'::jsonb),
      'removerIds', coalesce((select jsonb_agg(distinct archived_by) from matching where archived_by is not null), '[]'::jsonb),
      'clients', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', x.id, 'name', x.name,
                    'canFile', exists (select 1 from matching m where m.client_id = x.id and m.engagement_id is null),
                    'engagements', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name) order by e.name)
                                               from public.engagements e where e.id in (select m.engagement_id from matching m where m.client_id = x.id)), '[]'::jsonb)))
                    from public.clients x where x.id in (select client_id from matching)), '[]'::jsonb),
      'counts', jsonb_build_object(
        'clients', coalesce((select jsonb_object_agg(client_id, n) from (select client_id, count(*) as n from matching group by client_id) y), '{}'::jsonb),
        'records', coalesce((select jsonb_object_agg(record || ':' || record_id, n) from (select record, record_id, count(*) as n from matching group by record, record_id) y), '{}'::jsonb),
        'folders', coalesce((select jsonb_object_agg(folder_id, n) from (select folder_id, count(*) as n from matching where folder_id is not null group by folder_id) y), '{}'::jsonb))
    )$q$, private.document_from(args), private.document_where(args))
    using c, args into result;
  return result;
end;
$$;

-- As before, by name, counted on the id.
create or replace function public.document_category_counts(p_user uuid, p_team uuid default null, p_own boolean default false)
returns table (document_type text, files bigint)
language sql
stable
as $$
  select dc.name, n.files
    from (select v.category_id, count(*) as files
            from private.access_context(p_user) c, public.files f
            join public.file_versions v on v.file_id = f.id
           where (p_team is null or f.team_id = p_team)
             and private.sees(c, f.team_id, f.path, f.lock_root, f.uploaded_by)
             and (not p_own or f.uploaded_by = c.user_id or f.path && (c.added_ids || c.shared_ids))
           group by v.category_id) n
    join public.document_categories dc on dc.id = n.category_id
$$;

-- Replacing a function keeps its grants; said again so this file stands alone.
revoke execute on function private.refresh_files(uuid[]), private.document_where(jsonb) from public, anon, authenticated;
grant execute on function private.refresh_files(uuid[]), private.document_where(jsonb) to service_role;
revoke execute on function public.insert_document(text, uuid, uuid, uuid, jsonb), public.update_document_category(uuid, text, text, boolean, boolean, uuid),
  public.list_documents(uuid, jsonb, text, boolean, integer, integer, text), public.document_column_values(uuid, jsonb, text, integer),
  public.document_facets(uuid, jsonb), public.document_bin_tree(uuid, jsonb), public.document_category_counts(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.insert_document(text, uuid, uuid, uuid, jsonb), public.update_document_category(uuid, text, text, boolean, boolean, uuid),
  public.list_documents(uuid, jsonb, text, boolean, integer, integer, text), public.document_column_values(uuid, jsonb, text, integer),
  public.document_facets(uuid, jsonb), public.document_bin_tree(uuid, jsonb), public.document_category_counts(uuid, uuid, boolean)
  to service_role;
