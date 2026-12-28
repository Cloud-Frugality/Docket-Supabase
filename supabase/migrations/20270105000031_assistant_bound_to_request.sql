-- An approval in Docket was bound to whichever session of the same person and app reached mcp first within
-- 15 minutes, so someone with only the password could make a session of their own through Auth (aal1) and
-- have it take the approval the person had just given with MFA. Now an approval belongs to the one sign-in
-- request it was given for, and only the session Auth makes from that request's code is bound to it.

-- Auth turns a request's code into a session in one transaction: it locks the request's row for update,
-- inserts the session, then deletes the request. So while the session goes in, the request it came from is
-- the one row of that person and app whose xmax is this transaction. (xmax is a 32-bit xid, so the full one
-- is cut down to compare.) Nothing here may stop Auth's sign-in: if it fails, the session is left unbound
-- and mcp refuses it.
create or replace function private.bind_assistant_request()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.oauth_client_id is null then
    return null;
  end if;
  update public.assistant_approvals a
     set session_id = new.id, bound_at = now()
   where a.user_id = new.user_id
     and a.client_id = new.oauth_client_id
     and a.session_id is null
     and a.revoked_at is null
     and a.authorization_id in (
       select o.authorization_id
         from auth.oauth_authorizations o
        where o.user_id = new.user_id
          and o.client_id = new.oauth_client_id
          and o.xmax::text = (pg_current_xact_id()::text::numeric % 4294967296)::text);
  return null;
exception when others then
  raise warning 'bind_assistant_request: %', sqlerrm;
  return null;
end;
$$;
revoke execute on function private.bind_assistant_request() from public, anon, authenticated;

drop trigger if exists bind_assistant_request on auth.sessions;
create trigger bind_assistant_request
  after insert or update of oauth_client_id on auth.sessions
  for each row execute function private.bind_assistant_request();

-- The approval an OAuth session stands on: the one bound to it when Auth made it. Null when there is none,
-- and the token is refused. Nothing is bound here any more; the name and arguments stay, as mcp calls it.
create or replace function public.bind_assistant_session(p_user uuid, p_client uuid, p_session uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'approvedAt', a.approved_at,
    'sessionCreatedAt', s.created_at,
    'clientName', c.client_name,
    'redirectUris', c.redirect_uris)
    from auth.sessions s
    join public.assistant_approvals a
      on a.session_id = s.id and a.user_id = p_user and a.client_id = p_client and a.revoked_at is null
    left join auth.oauth_clients c on c.id = p_client
   where s.id = p_session and s.user_id = p_user and s.oauth_client_id = p_client
$$;
revoke execute on function public.bind_assistant_session(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.bind_assistant_session(uuid, uuid, uuid) to service_role;
