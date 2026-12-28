-- The read policies are a second guard behind the Edge Functions, but they asked only for aal2. So a token
-- the functions refuse could still read tables straight from the API: one from an organisation Docket has
-- switched off, one whose session was signed out or is past its 14 days, or a disabled person's. Every
-- public table's restrictive policy now asks caller_gate too, as the functions do. The name stays, as the
-- backstop and the rulebook know it by it.

-- True while the caller's token would get past the functions' own gate.
create or replace function private.session_live()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select (g ->> 'status') = 'active' and (g ->> 'session')::boolean and not (g ->> 'suspended')::boolean
      from (select public.caller_gate((select auth.uid()), nullif((select auth.jwt() ->> 'session_id'), '')::uuid) as g) x),
    false)
$$;
revoke execute on function private.session_live() from public, anon;
grant execute on function private.session_live() to authenticated;

do $$
declare
  t record;
begin
  for t in
    select c.oid::regclass as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
  loop
    execute format('drop policy if exists "require aal2" on %s', t.name);
    execute format(
      'create policy "require aal2" on %s as restrictive for all to authenticated '
      'using ((select auth.jwt() ->> ''aal'') = ''aal2'' and (select private.session_live())) '
      'with check ((select auth.jwt() ->> ''aal'') = ''aal2'' and (select private.session_live()))',
      t.name);
  end loop;
end;
$$;

-- A new table gets the same, as it is made.
create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  cmd record;
begin
  for cmd in
    select * from pg_event_trigger_ddl_commands()
    where command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      and object_type in ('table', 'partitioned table')
  loop
    if cmd.schema_name = 'public' then
      execute format('alter table if exists %s enable row level security', cmd.object_identity);
      execute format(
        'create policy "require aal2" on %s as restrictive for all to authenticated '
        'using ((select auth.jwt() ->> ''aal'') = ''aal2'' and (select private.session_live())) '
        'with check ((select auth.jwt() ->> ''aal'') = ''aal2'' and (select private.session_live()))',
        cmd.object_identity);
    end if;
  end loop;
end;
$$;
