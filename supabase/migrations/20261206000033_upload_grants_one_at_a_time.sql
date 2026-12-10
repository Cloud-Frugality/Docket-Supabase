-- grant_uploads counted what someone held and then added to it, so requests sent together each saw the same
-- count and all passed the cap. One person's requests now wait for each other. A path sent twice, or one
-- already noted, no longer fails the whole request.
create or replace function public.grant_uploads(p_owner uuid, p_paths text[], p_cap integer)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  paths text[] := array(select distinct x from unnest(p_paths) x where x is not null);
begin
  perform pg_advisory_xact_lock(hashtextextended('upload_grants:' || p_owner::text, 0));
  delete from public.upload_grants g where g.owner = p_owner and g.at < now() - interval '24 hours';
  if (select count(*) from public.upload_grants g where g.owner = p_owner) + cardinality(paths) > p_cap then
    return false;
  end if;
  insert into public.upload_grants (path, owner) select unnest(paths), p_owner
  on conflict (path) do nothing;
  return true;
end
$$;
revoke execute on function public.grant_uploads(uuid, text[], integer) from public, anon, authenticated;
grant execute on function public.grant_uploads(uuid, text[], integer) to service_role;
