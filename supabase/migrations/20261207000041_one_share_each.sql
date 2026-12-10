-- One share for each item and person or team. add_share read for a share and
-- then inserted, so two at once could both insert, and changing or taking
-- back one left the other. Where there are two already, the one ending
-- soonest is kept, so nobody ends up seeing more than one of them allowed.
delete from public.document_shares s
 using (
   select id, row_number() over (
            partition by client_id, engagement_id, folder_id, family_id, profile_id, team_id
            order by expires_at asc nulls last, created_at desc, id
          ) as n
     from public.document_shares
 ) ranked
 where ranked.id = s.id and ranked.n > 1;

alter table public.document_shares add constraint document_shares_one_each
  unique nulls not distinct (client_id, engagement_id, folder_id, family_id, profile_id, team_id);
