-- Table privileges for Supabase's API roles.
--
-- Newer Supabase projects no longer grant the API roles access to new tables
-- automatically ("permission denied for table orgs" on 2026-12-14, even for
-- the service role). So the grants are explicit here:
--   * service_role (the server only): full access; it bypasses RLS by design.
--   * authenticated (signed-in staff): table access, but every row is still
--     filtered by the RLS policies in 0001_init.sql.
--   * anon (logged-out visitors): nothing.

grant usage on schema public to authenticated, service_role;

grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

revoke all on all tables in schema public from anon;

-- Tables added by later migrations get the same treatment.
alter default privileges in schema public grant select, insert, update, delete on tables to service_role, authenticated;
alter default privileges in schema public grant usage, select on sequences to service_role, authenticated;
alter default privileges in schema public revoke all on tables from anon;
