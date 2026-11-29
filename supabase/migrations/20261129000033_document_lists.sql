-- The document lists in SQL: one function builds the WHERE for a list's
-- filters, and the list, a column's values, the filter drawer's options, the
-- recycle bin's tree, the folder counts, the dashboard and the category counts
-- all read through it. Each is planned with the caller's own values, so it
-- runs at the indexes on files instead of reading the register whole.
--
-- The filters arrive as one jsonb, written by document-list.ts (listArgs):
--   removed      the recycle bin (each removed version) rather than the live files
--   own          Documents Own: only files the caller started or reaches
--   uploader     the bin at Own: only versions this person uploaded
--   shared       Shared with Me: what the caller reaches, across every team
--   teamId, records, types, statuses, approvalStates, kept, due, clientIds,
--   recordIds, folderId, under, direct, workTypes, uploaderIds, removedByIds,
--   search, nameContains, effective, createdOn, timeZone, today
-- The caller's access context is $1 in the text, the filters $2.

-- ---------------------------------------------------------------- the filters

-- The WHERE for a list, over files f, and in the bin file_versions v too.
-- Values go in as literals through format, so nothing sent can become SQL.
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
    parts := parts || format('%s.document_type = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'types')));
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
  return array_to_string(parts, ' and ');
end;
$$;
revoke execute on function private.document_where(jsonb) from public, anon, authenticated;

-- What one list reads from: the live files, or in the bin each removed version and its file.
create or replace function private.document_from(p jsonb)
returns text
language sql
immutable
as $$
  select case when coalesce((p ->> 'removed')::boolean, false)
              then 'public.file_versions v join public.files f on f.id = v.file_id'
              else 'public.files f' end
$$;
revoke execute on function private.document_from(jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------- the list

-- One page of the list, newest first unless a column is asked for, with the
-- next page's cursor and a total. p_sort is a register column the list sorts
-- by (document-list.ts parseSort), p_cursor what an earlier page returned. The
-- total is exact when the counters give it (a team, client, record or folder
-- with no other filter, for its members and admins) or there are 1,000 files
-- or fewer from the page on; otherwise it says how far it counted and
-- totalCapped is true.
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
      ('document_type', case when removed then 'v.document_type' else 'f.document_type' end, 'text'),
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

-- ---------------------------------------------------------------- one column's values

-- The distinct values one column has among the files the list would show,
-- after its filters; document-list.ts leaves out the filter on that column.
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
    when 'category' then format('select %1$s.document_type, %1$s.document_type, null::text', a)
    when 'status' then format('select %1$s.status, %1$s.status, null::text', a)
    when 'filedOn' then 'select coalesce(f.engagement_id, f.client_id)::text, coalesce((select e.name from public.engagements e where e.id = f.engagement_id), (select x.name from public.clients x where x.id = f.client_id)), case when f.engagement_id is null then ''client'' else ''engagement'' end'
    when 'uploadedBy' then format('select %1$s::text, coalesce((select pr.full_name from public.profiles pr where pr.id = %1$s), ''Unknown''), null::text',
                                  case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end)
    when 'createdOn' then format('select d, d, null::text from (select to_char((%s at time zone %L)::date, ''YYYY-MM-DD'') as d) x',
                                 case when removed then 'v.archived_at' else 'f.version_created_at' end, coalesce(nullif(p_args ->> 'timeZone', ''), 'UTC'))
  end;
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

-- ---------------------------------------------------------------- the filter drawer's options

-- Only the clients, categories, kinds of work and uploaders that have a file,
-- and how many files each client and record has, among the files the list shows.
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
             f.engagement_id, f.document_type, f.version_uploaded_by
        from %s where %s
    )
    select jsonb_build_object(
      'clients', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name) order by x.name)
                             from public.clients x where x.id in (select client_id from matching)), '[]'::jsonb),
      'types', coalesce((select jsonb_agg(t order by t) from (select distinct document_type as t from matching where document_type is not null) y), '[]'::jsonb),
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

-- ---------------------------------------------------------------- the recycle bin's tree

-- The clients, engagements and folders that hold a removed version, how many
-- each holds, and the categories and removers the bin's filters offer.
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
      select f.client_id, f.engagement_id, f.folder_id, v.document_type, v.archived_by,
             case when f.engagement_id is null then 'client' else 'engagement' end as record,
             coalesce(f.engagement_id, f.client_id) as record_id
        from %s where %s
    )
    select jsonb_build_object(
      'types', coalesce((select jsonb_agg(t order by t) from (select distinct document_type as t from matching) y), '[]'::jsonb),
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

-- ---------------------------------------------------------------- counts

-- How many files the list shows in each folder of a record, for the caller.
create or replace function public.document_folder_counts(p_user uuid, p_args jsonb)
returns table (folder_id uuid, files bigint)
language plpgsql
stable
set search_path = ''
as $$
declare
  c private.access_context := private.access_context(p_user);
begin
  return query execute format('select f.folder_id, count(*) from %s where %s and f.folder_id is not null group by f.folder_id',
                              private.document_from(p_args), private.document_where(p_args))
    using c, p_args;
end;
$$;

-- Home's counts: the files the list shows by approval state, and on hold.
create or replace function public.document_state_counts(p_user uuid, p_args jsonb)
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
    select jsonb_build_object(
      'byState', coalesce((select jsonb_object_agg(s, n) from (select f.approval_state as s, count(*) as n from %1$s where %2$s group by 1) y), '{}'::jsonb),
      'onHold', (select count(*) from %1$s where %2$s and f.on_hold))$q$,
    private.document_from(p_args), private.document_where(p_args))
    using c, p_args into result;
  return result;
end;
$$;

-- Every file waiting for approval that the caller sees, in one team or all,
-- whoever uploaded it: an approver need not own it.
create or replace function public.waiting_documents(p_user uuid, p_team uuid default null)
returns setof public.document_register
language sql
stable
as $$
  select r.*
    from private.access_context(p_user) c, public.files f
    join public.document_register r on r.id = f.latest_version_id
   where f.approval_state = 'pending' and f.archived_at is null
     and (p_team is null or f.team_id = p_team)
     and private.sees(c, f.team_id, f.path, f.lock_root, f.uploaded_by)
$$;

-- How many versions use each category, among the files the caller sees (at
-- Own, the ones Own shows), in one team or all.
create or replace function public.document_category_counts(p_user uuid, p_team uuid default null, p_own boolean default false)
returns table (document_type text, files bigint)
language sql
stable
as $$
  select v.document_type, count(*)
    from private.access_context(p_user) c, public.files f
    join public.file_versions v on v.file_id = f.id
   where (p_team is null or f.team_id = p_team)
     and private.sees(c, f.team_id, f.path, f.lock_root, f.uploaded_by)
     and (not p_own or f.uploaded_by = c.user_id or f.path && (c.added_ids || c.shared_ids))
   group by v.document_type
$$;

revoke execute on function public.list_documents(uuid, jsonb, text, boolean, integer, integer, text),
  public.document_column_values(uuid, jsonb, text, integer), public.document_facets(uuid, jsonb), public.document_bin_tree(uuid, jsonb),
  public.document_folder_counts(uuid, jsonb), public.document_state_counts(uuid, jsonb), public.waiting_documents(uuid, uuid),
  public.document_category_counts(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.list_documents(uuid, jsonb, text, boolean, integer, integer, text),
  public.document_column_values(uuid, jsonb, text, integer), public.document_facets(uuid, jsonb), public.document_bin_tree(uuid, jsonb),
  public.document_folder_counts(uuid, jsonb), public.document_state_counts(uuid, jsonb), public.waiting_documents(uuid, uuid),
  public.document_category_counts(uuid, uuid, boolean)
  to service_role;

-- ---------------------------------------------------------------- the caller, in one read

-- What the functions ask about the caller on every request, in one round trip:
-- whether they are active, their level on every entity, their teams, the
-- organisation's settings, and what they are added to and shared.
create or replace function public.caller_context(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'active', c.active,
    'globalAdmin', c.global_admin,
    'teams', coalesce((select jsonb_agg(jsonb_build_object('teamId', m.team_id, 'role', m.role)) from public.team_members m where m.user_id = p_user), '[]'::jsonb),
    'levels', coalesce((select jsonb_object_agg(e.entity, jsonb_build_object('read', l.read_level, 'write', l.write_level, 'delete', l.delete_level))
                          from (select distinct p.entity from public.access_role_permissions p) e
                          cross join lateral public.caller_permission_levels(p_user, e.entity) l), '{}'::jsonb),
    'organisation', (select jsonb_build_object(
                       'defaultCountryCode', o.default_country_code, 'lockCountry', o.lock_country,
                       'defaultCurrency', o.default_currency, 'lockCurrency', o.lock_currency,
                       'timeZone', o.time_zone, 'dateFormat', o.date_format,
                       'clientsEnabled', o.clients_enabled, 'engagementsEnabled', o.engagements_enabled,
                       'allowSelfApproval', o.allow_self_approval)
                       from public.organisations o order by o.created_at limit 1),
    'access', jsonb_build_object('addedIds', to_jsonb(c.added_ids), 'sharedIds', to_jsonb(c.shared_ids)))
  from private.access_context(p_user) c
$$;
revoke execute on function public.caller_context(uuid) from public, anon, authenticated;
grant execute on function public.caller_context(uuid) to service_role;
