-- The list's Created filter becomes a range of days (createdFrom, createdTo), Size gets a filter by band, and
-- each column value says how many files it holds, for the app's column filters.

-- Which band a file's size falls in, as the Size filter names them.
create or replace function private.size_band(bytes bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when bytes < 1048576 then 'small' when bytes <= 10485760 then 'medium' else 'large' end;
$$;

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
  -- A range of days, each end kept, in the organisation's zone. Either end may be left open.
  if coalesce(p ->> 'createdFrom', '') <> '' then
    parts := parts || format('(%s at time zone %L)::date >= %L::date', created, zone, p ->> 'createdFrom');
  end if;
  if coalesce(p ->> 'createdTo', '') <> '' then
    parts := parts || format('(%s at time zone %L)::date <= %L::date', created, zone, p ->> 'createdTo');
  end if;
  -- Size bands: small under 1 MB, medium 1 to 10 MB, large over 10 MB.
  if jsonb_array_length(coalesce(p -> 'sizes', '[]')) > 0 then
    parts := parts || format('private.size_band(%s.size_bytes) = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'sizes')));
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

-- document_column_values with a count each, under a new name so nothing live is dropped. The old one
-- stays for an app that hasn't updated and can go once none is left.
create or replace function public.document_value_counts(p_user uuid, p_args jsonb, p_column text, p_limit integer)
returns table (value text, label text, record text, files bigint)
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
    when 'size' then format('select private.size_band(%1$s.size_bytes), private.size_band(%1$s.size_bytes), null::text', a)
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
    'select s.value, min(s.label), s.record, count(*) from %s, lateral (%s) s (value, label, record) where %s and s.value is not null and s.value <> '''''
    || ' group by s.value, s.record order by %s min(s.label), s.value limit %s',
    private.document_from(p_args), shown, private.document_where(p_args),
    -- Days read newest first; everything else by name.
    case when p_column = 'createdOn' then 's.value desc,' when p_column = 'size' then 'position(s.value in ''small medium large''),' else '' end, greatest(1, least(coalesce(p_limit, 501), 1001)))
    using c, p_args;
end;
$$;

revoke execute on function private.size_band(bigint), private.document_where(jsonb) from public, anon, authenticated;
grant execute on function private.size_band(bigint), private.document_where(jsonb) to service_role;
revoke execute on function public.document_value_counts(uuid, jsonb, text, integer) from public, anon, authenticated;
grant execute on function public.document_value_counts(uuid, jsonb, text, integer) to service_role;
