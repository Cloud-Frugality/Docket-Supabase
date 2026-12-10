-- An upload address was handed out without a note of who got it, so anyone who learnt a path could file
-- what was sent there, and one person could collect addresses (each good for a file of the largest size)
-- without end. Each address is now noted against the person it was given to: only they can file it, once,
-- and nobody holds more than a few hundred not yet filed.
create table public.upload_grants (
  path text primary key,
  owner uuid not null,
  at timestamptz not null default now()
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.upload_grants enable row level security;
create index upload_grants_owner on public.upload_grants (owner);

-- Notes the addresses for p_owner, unless that would leave them holding more than p_cap not yet filed.
-- One never filed stops counting after a day, when the nightly sweep clears what was sent to it.
create or replace function public.grant_uploads(p_owner uuid, p_paths text[], p_cap integer)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  delete from public.upload_grants g where g.owner = p_owner and g.at < now() - interval '24 hours';
  if (select count(*) from public.upload_grants g where g.owner = p_owner) + coalesce(cardinality(p_paths), 0) > p_cap then
    return false;
  end if;
  insert into public.upload_grants (path, owner) select unnest(p_paths), p_owner;
  return true;
end
$$;
revoke execute on function public.grant_uploads(uuid, text[], integer) from public, anon, authenticated;
grant execute on function public.grant_uploads(uuid, text[], integer) to service_role;
