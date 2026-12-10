-- Resetting someone's MFA removed their authenticator but left them signed in: a session opened with the
-- old authenticator went on working, for up to 14 days. This ends every session a person has, so whoever
-- holds one is out at the next request (caller_gate finds no session) and signs in again.
create or replace function public.end_sessions(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  ended integer;
begin
  -- Their refresh tokens go with the sessions.
  delete from auth.sessions where user_id = p_user;
  get diagnostics ended = row_count;
  return ended;
end;
$$;
revoke execute on function public.end_sessions(uuid) from public, anon, authenticated;
grant execute on function public.end_sessions(uuid) to service_role;
