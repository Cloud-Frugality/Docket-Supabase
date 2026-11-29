-- The list functions are plain SQL now, folded into the query the Edge Functions send as
-- service_role, so that role has to be able to call the rule helpers they use. The private
-- schema is not exposed through the API, so nothing outside the functions can reach them.
grant usage on schema private to service_role;
grant execute on all functions in schema private to service_role;
alter default privileges in schema private grant execute on functions to service_role;
