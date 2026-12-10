-- Faster sorting by a name, and faster filters on a form field.
--
-- A form field's answers were only on a file's versions, so every filter, value list and Advanced Find
-- condition on one read the latest version again for each file in turn. They are now kept on the file's
-- own row with the rest of its latest details.
--
-- Sorting by Category, Work Type, Filed Under or Uploaded By looked the name up for each file in turn.
-- The table of names is now joined in once.

alter table public.files add column if not exists custom jsonb not null default '{}'::jsonb;

CREATE OR REPLACE FUNCTION private.refresh_files(p_ids uuid[])
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
           l.on_hold, l.retain_until, l.uploaded_by, l.created_at, l.updated_at, coalesce(l.custom, '{}'::jsonb) as custom,
           case when c.live = 0 then c.last_removed end as archived_at
      from latest l join counted c on c.file_id = l.file_id
  )
  update public.files f
     set latest_version_id = s.latest_version_id, version = s.version, version_count = s.version_count, file_name = s.file_name,
         content_type = s.content_type, size_bytes = s.size_bytes, category_id = s.category_id, status = s.status,
         reference = s.reference, effective_from = s.effective_from, effective_to = s.effective_to, note = s.note,
         approval_state = s.approval_state, on_hold = s.on_hold, retain_until = s.retain_until,
         version_uploaded_by = s.uploaded_by, version_created_at = s.created_at, updated_at = s.updated_at, archived_at = s.archived_at,
         custom = s.custom
    from shown s
   where f.id = s.file_id
     and (f.latest_version_id, f.version, f.version_count, f.file_name, f.content_type, f.size_bytes, f.category_id, f.status,
          f.reference, f.effective_from, f.effective_to, f.note, f.approval_state, f.on_hold, f.retain_until,
          f.version_uploaded_by, f.version_created_at, f.updated_at, f.archived_at, f.custom)
         is distinct from
         (s.latest_version_id, s.version, s.version_count, s.file_name, s.content_type, s.size_bytes, s.category_id, s.status,
          s.reference, s.effective_from, s.effective_to, s.note, s.approval_state, s.on_hold, s.retain_until,
          s.uploaded_by, s.created_at, s.updated_at, s.archived_at, s.custom);

  -- A file whose last version was deleted goes with it.
  delete from public.files f
   where f.id = any(p_ids)
     and not exists (select 1 from public.file_versions v where v.file_id = f.id);
end;
$function$;

-- The answers each file has now. Nothing about a file changes that anyone is told of, so its triggers
-- (the log of changes, the word to every Docket) stay quiet while this runs.
alter table public.files disable trigger user;
update public.files f
   set custom = coalesce(v.custom, '{}'::jsonb)
  from (select distinct on (x.file_id) x.file_id, x.custom
          from public.file_versions x
         order by x.file_id, (x.archived_at is null) desc, x.version desc) v
 where v.file_id = f.id and f.custom is distinct from coalesce(v.custom, '{}'::jsonb);
alter table public.files enable trigger user;

CREATE OR REPLACE FUNCTION private.document_where(p jsonb)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
  answers text := case when removed then 'v.custom' else 'f.custom' end;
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
    -- The clients and engagements of that name are looked up here, once, and named by id, so each part of
    -- the search can use an index of its own.
    parts := parts || format(
      '(%1$s.file_name ilike %2$L or %1$s.reference ilike %2$L or %1$s.note ilike %2$L'
      || ' or f.client_id = any(%3$L::uuid[]) or f.engagement_id = any(%4$L::uuid[]))', a, pattern,
      array(select x.id from public.clients x where x.name ilike pattern),
      array(select x.id from public.engagements x where x.name ilike pattern));
  end if;
  if coalesce(p ->> 'nameContains', '') <> '' then
    parts := parts || format('%s.file_name ilike %L', a, '%' || replace(replace(p ->> 'nameContains', '\', '\\'), '_', '\_') || '%');
  end if;
  -- Days are the organisation's.
  if jsonb_array_length(coalesce(p -> 'createdOn', '[]')) > 0 then
    parts := parts || format('(%s at time zone %L)::date = any(%L::date[])', created, zone, array(select jsonb_array_elements_text(p -> 'createdOn')));
  end if;
  -- A range of days, each end kept, in the organisation's zone. Either end may be left open. The stored
  -- time is compared as it is, with the start and end of the days, so the index by time is used.
  if coalesce(p ->> 'createdFrom', '') <> '' then
    parts := parts || format('%s >= %s', created, private.day_start(p ->> 'createdFrom', zone));
  end if;
  if coalesce(p ->> 'createdTo', '') <> '' then
    parts := parts || format('%s < %s', created, private.day_end(p ->> 'createdTo', zone));
  end if;
  -- Size bands: small under 1 MB, medium 1 to 10 MB, large over 10 MB.
  if jsonb_array_length(coalesce(p -> 'sizes', '[]')) > 0 then
    parts := parts || private.size_ranges(a || '.size_bytes', array(select jsonb_array_elements_text(p -> 'sizes')));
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
  -- Advanced Find's conditions, checked by document-find.ts before they come.
  if jsonb_typeof(p -> 'find') = 'object' then
    parts := parts || private.find_where(p -> 'find', removed, zone, today);
  end if;
  return array_to_string(parts, ' and ');
end;
$function$;

CREATE OR REPLACE FUNCTION private.find_condition(c jsonb, removed boolean, zone text, today date)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  a text := case when removed then 'v' else 'f' end;
  field text := c ->> 'field';
  op text := c ->> 'op';
  vals text[] := array(select jsonb_array_elements_text(coalesce(c -> 'values', '[]')));
  first text := c -> 'values' ->> 0;
  col text;
  hit text;
  parts text[] := array[]::text[];
begin
  -- Text: the name, the reference, the note, or a category field's answer.
  if field in ('name', 'reference', 'note') or field like 'custom:%' then
    col := case field
      when 'name' then a || '.file_name'
      when 'reference' then a || '.reference'
      when 'note' then a || '.note'
      else format('(%s ->> %L)', case when removed then 'v.custom' else 'f.custom' end, substr(field, 8))
    end;
    hit := case op
      when 'contains' then format('%s ilike %L', col, '%' || private.find_like(first) || '%')
      when 'notContains' then format('coalesce(%s, '''') not ilike %L', col, '%' || private.find_like(first) || '%')
      when 'is' then format('lower(%s) = lower(%L)', col, first)
      when 'startsWith' then format('%s ilike %L', col, private.find_like(first) || '%')
      when 'empty' then format('coalesce(%s, '''') = ''''', col)
      when 'notEmpty' then format('coalesce(%s, '''') <> ''''', col)
      when 'anyOf' then format('%s = any(%L::text[])', col, vals)
      when 'noneOf' then format('not coalesce(%s = any(%L::text[]), false)', col, vals)
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return hit;
  end if;

  -- Created: days in the organisation's zone.
  if field = 'created' then
    -- The stored time against the start and end of the days, so the index by time is used.
    col := case when removed then 'v.archived_at' else 'f.version_created_at' end;
    hit := case op
      when 'on' then format('(%1$s >= %2$s and %1$s < %3$s)', col, private.day_start(first, zone), private.day_end(first, zone))
      when 'before' then format('%s < %s', col, private.day_start(first, zone))
      when 'after' then format('%s >= %s', col, private.day_end(first, zone))
      when 'between' then format('(%1$s >= %2$s and %1$s < %3$s)', col, private.day_start(vals[1], zone), private.day_end(vals[2], zone))
      when 'last' then format('%s >= %s', col, private.day_end((today - first::integer)::text, zone))
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return hit;
  end if;

  -- A file with none: no category, or no kind of work (a client's own files have none).
  if op in ('empty', 'notEmpty') then
    hit := case field
      when 'category' then format('%s.category_id is not null', a)
      when 'workType' then 'f.engagement_id in (select e.id from public.engagements e where e.engagement_type_id is not null)'
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return case when op = 'empty' then format('not coalesce(%s, false)', hit) else hit end;
  end if;

  -- Choices: what "any of" finds; "none of" is everything else, files with nothing there included.
  hit := case field
    when 'category' then format('%s.category_id = any(%L::uuid[])', a,
                                array(select x.id from public.document_categories x where x.name = any(vals)))
    when 'workType' then format('f.engagement_id in (select e.id from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where t.name = any(%L::text[]))', vals)
    when 'filedOn' then format('(f.engagement_id = any(%1$L::uuid[]) or (f.engagement_id is null and f.client_id = any(%1$L::uuid[])))', vals)
    when 'client' then format('f.client_id = any(%L::uuid[])', vals)
    when 'status' then format('%s.status = any(%L::text[])', a, vals)
    when 'approval' then format('%s.approval_state = any(%L::text[])', a, vals)
    when 'size' then private.size_ranges(a || '.size_bytes', vals)
    when 'fileType' then format('private.file_kind(%s.file_name) = any(%L::text[])', a, vals)
    when 'uploadedBy' then format('%s = any(%L::uuid[])', case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end, vals)
  end;
  if field = 'keeping' then
    if 'held' = any(vals) then parts := parts || format('%s.on_hold', a); end if;
    if 'retained' = any(vals) then parts := parts || format('%s.retain_until > %L::date', a, today); end if;
    if 'due' = any(vals) then parts := parts || format('(%1$s.retain_until <= %2$L::date and not %1$s.on_hold)', a, today); end if;
    hit := '(' || array_to_string(parts, ' or ') || ')';
  elsif field = 'window' then
    if 'in_force' = any(vals) then parts := parts || format('((%1$s.effective_from is null or %1$s.effective_from <= %2$L::date) and (%1$s.effective_to is null or %1$s.effective_to >= %2$L::date))', a, today); end if;
    if 'expiring' = any(vals) then parts := parts || format('(%1$s.effective_to >= %2$L::date and %1$s.effective_to <= %3$L::date)', a, today, today + 60); end if;
    if 'expired' = any(vals) then parts := parts || format('%1$s.effective_to < %2$L::date', a, today); end if;
    -- A contract window is only signed paper's.
    hit := format('(%s.status = %L and (%s))', a, 'Signed', array_to_string(parts, ' or '));
  end if;
  if hit is null or op not in ('anyOf', 'noneOf') then
    raise exception 'Invalid find condition.';
  end if;
  return case when op = 'noneOf' then format('not coalesce(%s, false)', hit) else hit end;
end;
$function$;

CREATE OR REPLACE FUNCTION public.document_value_counts(p_user uuid, p_args jsonb, p_column text, p_limit integer)
 RETURNS TABLE(value text, label text, record text, files bigint)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
    when 'size' then format('select private.size_band(%1$s.size_bytes), private.size_band(%1$s.size_bytes), null::text', a)
    when 'createdOn' then format('select d, d, null::text from (select to_char((%s at time zone %L)::date, ''YYYY-MM-DD'') as d) x',
                                 case when removed then 'v.archived_at' else 'f.version_created_at' end, coalesce(nullif(p_args ->> 'timeZone', ''), 'UTC'))
  end;
  -- custom:<key> is one field's answers, as document-list.ts checks the key.
  if p_column ~ '^custom:[a-z0-9-]{1,40}$' then
    shown := format('select y.value, y.value, null::text from (select %s ->> %L as value) y',
                    case when removed then 'v.custom' else 'f.custom' end,
                    substr(p_column, 8));
  end if;
  if shown is null then
    raise exception 'Invalid column.';
  end if;
  return query execute format(
    'select s.value, min(s.label), s.record, count(*) from %s, lateral (%s) s (value, label, record) where %s and s.value is not null and s.value <> '''''
    || ' group by s.value, s.record order by %s min(s.label), s.value limit %s',
    private.document_from(p_args), shown, private.document_where(p_args),
    -- Days read newest first; everything else by name.
    case when p_column = 'createdOn' then 's.value desc,' when p_column = 'size' then 'position(s.value in ''small medium large''),' else '' end, greatest(1, least(coalesce(p_limit, 501), 1001)))
    using c, p_args;
end;
$function$;

CREATE OR REPLACE FUNCTION public.list_documents(p_user uuid, p_args jsonb, p_sort text DEFAULT NULL::text, p_ascending boolean DEFAULT true, p_offset integer DEFAULT 0, p_limit integer DEFAULT 24, p_cursor text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  c private.access_context := private.access_context(p_user);
  removed boolean := coalesce((p_args ->> 'removed')::boolean, false);
  from_part text := private.document_from(p_args);
  where_part text := private.document_where(p_args);
  -- The same, joined to the table a sort by name reads its names from.
  sort_from text := private.document_from(p_args);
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
      ('document_type', 'sk.name', 'text'),
      ('status', case when removed then 'v.status' else 'f.status' end, 'text'),
      ('size_bytes', case when removed then 'v.size_bytes' else 'f.size_bytes' end, 'bigint'),
      ('created_at', case when removed then 'v.created_at' else 'f.version_created_at' end, 'timestamptz'),
      ('archived_at', 'v.archived_at', 'timestamptz'),
      ('work_type', 'sk.name', 'text'),
      ('record_name', 'coalesce(ske.name, skc.name)', 'text'),
      ('uploaded_by_name', 'sk.full_name', 'text')
    ) x (name, sql, type) where x.name = p_sort;
    if key_sql is null then
      raise exception 'Invalid sort.';
    end if;
    -- A name kept in another table is joined in once, not looked up for each file in turn.
    sort_from := sort_from || case p_sort
      when 'document_type' then format(' left join public.document_categories sk on sk.id = %s.category_id', case when removed then 'v' else 'f' end)
      when 'work_type' then ' left join public.engagements ske on ske.id = f.engagement_id left join public.engagement_types sk on sk.id = ske.engagement_type_id'
      when 'record_name' then ' left join public.engagements ske on ske.id = f.engagement_id left join public.clients skc on skc.id = f.client_id'
      when 'uploaded_by_name' then format(' left join public.profiles sk on sk.id = %s', case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end)
      else '' end;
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
                 tie, sort_from, where_part, keyset, key_sql, case when descending then 'desc' else 'asc' end, p_offset, p_limit + 1)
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
    execute format('select (%s)::text from %s where %s and %s = %L::uuid', key_sql, sort_from,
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
$function$;
