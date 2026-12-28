-- Own on Engagements means the engagements a team of yours owns, as every function has it. The table's read
-- policy lost that rule when it moved to the visibility rule, so someone at Own who was listed on another
-- team's client could read that client's engagements straight from the API. It is back, as the clients
-- policy beside it keeps its own Own rule.
drop policy if exists "engagements readable through the Engagements role" on public.engagements;
create policy "engagements readable through the Engagements role" on public.engagements
  for select to authenticated
  using (
    private.my_access_level('Engagements', 'read') > 0
    and private.sees((select private.access_context(auth.uid())), team_id, array[client_id, id], lock_root, null)
    and (private.my_access_level('Engagements', 'read') = 2 or team_id in (select private.my_team_ids()))
  );
