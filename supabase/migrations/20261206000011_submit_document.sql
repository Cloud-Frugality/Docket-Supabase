-- Sending a file for approval cleared the approvals of its last round and then changed its state, as two
-- requests. A submit that lost to another (or to a first approval of the new round) wiped approvals just
-- given and was then refused. Both now happen together, and only for the submit that takes hold.
-- Returns false when the file was not there to be sent (already waiting or approved).
create or replace function public.submit_document(p_version uuid, p_by uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.file_versions
     set approval_state = 'pending', decided_for_group = false, submitted_by = p_by, submitted_at = now(),
         decided_by = null, decided_for = null, decided_at = null, decision_comment = null
   where id = p_version and approval_state in ('none', 'sent_back');
  if not found then
    return false;
  end if;
  -- A new round starts with nobody's approval.
  delete from public.document_approvals a where a.document_id = p_version;
  return true;
end
$$;
revoke execute on function public.submit_document(uuid, uuid) from public, anon, authenticated;
grant execute on function public.submit_document(uuid, uuid) to service_role;
