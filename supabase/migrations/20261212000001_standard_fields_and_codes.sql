-- A form's own fields become three kinds (form-fields.ts): the ones it always has (a name; an engagement's
-- client, team and type), standard fields the organisation may put on any of the client, engagement and
-- folder forms (industry, country, contact name, contact email, reference, dates), and what Docket fills in:
-- an ID, and who made and last changed the record, and when.
--
-- Nothing is dropped. A client's short name and an engagement's description are no longer read or written,
-- and their columns stay.

-- ---------------------------------------------------------------- standard answers
-- An answer is kept in the column the table already has for it; the rest sit in `standard`, by field id.
alter table public.clients add column standard jsonb not null default '{}'::jsonb;
alter table public.engagements add column standard jsonb not null default '{}'::jsonb;
alter table public.document_folders add column standard jsonb not null default '{}'::jsonb;

-- No standard field has to be on a form, so none of their columns has to be filled.
alter table public.clients alter column industry drop not null, alter column country_code drop not null;
alter table public.engagements
  alter column country_code drop not null,
  alter column start_date drop not null,
  alter column end_date drop not null;

-- A folder now says who changed it last, and when, as clients and engagements do.
alter table public.document_folders
  add column updated_at timestamptz,
  add column updated_by uuid references public.profiles (id) on delete set null;

-- ---------------------------------------------------------------- the layout
-- The standard fields the organisation makes required on a form, by id. Only its own sets have any.
alter table public.form_field_sets add column required jsonb not null default '[]'::jsonb;

-- A saved layout now decides which standard fields are on its form, so each one is brought to the new names
-- with every field the form had: the short name and the description go, a client's head office is its
-- country, and whatever the form started with and the layout left out (an engagement's dates were never in
-- one) is added at the end. A form with no layout saved needs nothing: it starts with the same fields.
update public.form_field_sets s
   set layout = (
     select coalesce(jsonb_agg(case when x.token = 'built-in:head-office' then 'built-in:country' else x.token end order by x.n), '[]'::jsonb)
       from jsonb_array_elements_text(s.layout) with ordinality as x(token, n)
      where x.token not in ('built-in:short-name', 'built-in:description'))
 where jsonb_typeof(s.layout) = 'array' and s.layout <> '[]'::jsonb;

update public.form_field_sets s
   set layout = s.layout || (
     select coalesce(jsonb_agg(d.token order by d.n), '[]'::jsonb)
       from (values
         ('client', 'built-in:name', 1), ('client', 'built-in:industry', 2), ('client', 'built-in:country', 3),
         ('client', 'built-in:contact-name', 4), ('client', 'built-in:contact-email', 5),
         ('engagement', 'built-in:client', 1), ('engagement', 'built-in:name', 2), ('engagement', 'built-in:reference', 3),
         ('engagement', 'built-in:team', 4), ('engagement', 'built-in:type', 5), ('engagement', 'built-in:country', 6),
         ('engagement', 'built-in:dates', 7),
         ('folder', 'built-in:name', 1)
       ) as d(kind, token, n)
      where d.kind = s.kind and not s.layout ? d.token)
 where jsonb_typeof(s.layout) = 'array' and s.layout <> '[]'::jsonb;

-- A field shown only for some head offices now waits on the country.
update public.form_field_sets
   set fields = replace(fields::text, '"built-in:head-office"', '"built-in:country"')::jsonb
 where fields::text like '%"built-in:head-office"%';

drop function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb);

-- Saves one set whole, made the first time it is saved. A null layout or required keeps the one there.
create function public.save_form_field_set(p_kind text, p_team uuid, p_category uuid, p_fields jsonb, p_actor uuid,
                                           p_layout jsonb default null, p_required jsonb default null)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.form_field_sets (kind, team_id, category_id, fields, layout, required, updated_at, updated_by)
  values (p_kind, p_team, p_category, p_fields, coalesce(p_layout, '[]'::jsonb), coalesce(p_required, '[]'::jsonb), now(), p_actor)
  on conflict (kind, coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
               coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set fields = excluded.fields,
                layout = coalesce(p_layout, public.form_field_sets.layout),
                required = coalesce(p_required, public.form_field_sets.required),
                updated_at = excluded.updated_at, updated_by = excluded.updated_by
$$;
revoke execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb) to service_role;

-- ---------------------------------------------------------------- the ID
-- A short code Docket gives every client (L1), engagement (L2) and folder (L3): the level, then eight
-- characters from an alphabet with no 0 or O and no 1, I or L, so it can be read out. It never changes.
create function private.new_record_code(p_prefix text)
returns text
language sql
volatile
set search_path = ''
as $$
  select p_prefix || '-' || string_agg(substr('23456789ABCDEFGHJKMNPQRSTUVWXYZ', 1 + floor(random() * 31)::int, 1), '')
    from generate_series(1, 8)
$$;
revoke execute on function private.new_record_code(text) from public, anon, authenticated;

alter table public.clients add column code text;
alter table public.engagements add column code text;
alter table public.document_folders add column code text;

-- The rows already there get theirs now. Their triggers are off for it: giving a record its code is not a
-- change anyone should be told about.
alter table public.clients disable trigger user;
alter table public.engagements disable trigger user;
alter table public.document_folders disable trigger user;

update public.clients set code = private.new_record_code('L1');
update public.engagements set code = private.new_record_code('L2');
update public.document_folders set code = private.new_record_code('L3');

-- Two the same is next to impossible, but the unique indexes below would stop the migration, so any are
-- rolled again until there are none.
do $$
begin
  loop
    update public.clients set code = private.new_record_code('L1')
     where id in (select id from (select id, row_number() over (partition by code order by id) as n from public.clients) d where d.n > 1);
    exit when not found;
  end loop;
  loop
    update public.engagements set code = private.new_record_code('L2')
     where id in (select id from (select id, row_number() over (partition by code order by id) as n from public.engagements) d where d.n > 1);
    exit when not found;
  end loop;
  loop
    update public.document_folders set code = private.new_record_code('L3')
     where id in (select id from (select id, row_number() over (partition by code order by id) as n from public.document_folders) d where d.n > 1);
    exit when not found;
  end loop;
end
$$;

alter table public.clients enable trigger user;
alter table public.engagements enable trigger user;
alter table public.document_folders enable trigger user;

alter table public.clients alter column code set not null;
alter table public.engagements alter column code set not null;
alter table public.document_folders alter column code set not null;
create unique index clients_code on public.clients (code);
create unique index engagements_code on public.engagements (code);
create unique index document_folders_code on public.document_folders (code);

-- A new row is given a code nobody has, whatever it was sent with, and a code is never changed afterwards.
-- With its owner's rights, as whoever adds the row need not be able to read the table.
create function private.set_record_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  taken boolean;
begin
  if tg_op = 'UPDATE' then
    new.code := old.code;
    return new;
  end if;
  loop
    new.code := private.new_record_code(tg_argv[0]);
    execute format('select exists (select 1 from %I.%I where code = $1)', tg_table_schema, tg_table_name) into taken using new.code;
    exit when not taken;
  end loop;
  return new;
end
$$;
revoke execute on function private.set_record_code() from public, anon, authenticated;

create trigger record_code before insert or update of code on public.clients
  for each row execute function private.set_record_code('L1');
create trigger record_code before insert or update of code on public.engagements
  for each row execute function private.set_record_code('L2');
create trigger record_code before insert or update of code on public.document_folders
  for each row execute function private.set_record_code('L3');
