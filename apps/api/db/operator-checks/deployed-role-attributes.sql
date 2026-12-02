-- Operator-run, read-only role attribute check for an AEGIS database.
--
-- What this file is: a SELECT-only checker. It runs inside one READ ONLY transaction, which is rolled back at the end.
-- What it reads: catalogue metadata only. Role names and the attributes rolsuper, rolbypassrls, rolcreaterole, rolcreatedb,
-- rolinherit, rolreplication and rolcanlogin; role memberships among the expected roles; and the owners of SECURITY DEFINER
-- functions in the aegis and aegis_authority schemas, with the owners' rolsuper and rolbypassrls.
-- What it never reads: password hashes (pg_authid, pg_shadow, rolpassword), application tables or rows, secrets, or connection
-- settings. It does not create, alter or grant anything.
--
-- What running it does NOT do: it does not establish the state of any deployed database by itself. Adding this file to the
-- repository is not evidence of deployed state. An authorized operator must run it against each deployed database they are
-- authorized to inspect, and the only output to share is the metadata this file prints.
--
-- How an authorized operator runs it (connection details come from the operator's own environment, never from this file):
--   psql --no-psqlrc --set ON_ERROR_STOP=1 --file apps/api/db/operator-checks/deployed-role-attributes.sql
-- Share only the rows printed. Do not share connection strings, host names, or any other output.

BEGIN READ ONLY;

-- 1. Expected runtime and owner roles: their attributes. A missing role returns no row, which is itself a result.
SELECT 'role' AS kind, r.rolname AS name, r.rolcanlogin AS can_login, r.rolsuper AS superuser, r.rolbypassrls AS bypass_rls,
       r.rolcreaterole AS create_role, r.rolcreatedb AS create_db, r.rolinherit AS inherit, r.rolreplication AS replication
FROM pg_roles r
WHERE r.rolname IN ('aegis_app', 'aegis_ingest', 'aegis_gateway', 'aegis_orchestrator', 'aegis_authority_owner')
ORDER BY r.rolname;

-- 2. Role memberships in which an expected role is the member or the granted role. Names only.
SELECT 'membership' AS kind, m.rolname AS member, g.rolname AS granted_role
FROM pg_auth_members a
JOIN pg_roles m ON m.oid = a.member
JOIN pg_roles g ON g.oid = a.roleid
WHERE m.rolname IN ('aegis_app', 'aegis_ingest', 'aegis_gateway', 'aegis_orchestrator', 'aegis_authority_owner')
   OR g.rolname IN ('aegis_app', 'aegis_ingest', 'aegis_gateway', 'aegis_orchestrator', 'aegis_authority_owner')
ORDER BY 2, 3;

-- 3. Owners of SECURITY DEFINER functions in the two authority schemas, with the owner's attributes. Function names are metadata.
SELECT 'definer' AS kind, n.nspname || '.' || p.proname AS name, o.rolname AS owner,
       o.rolsuper AS owner_superuser, o.rolbypassrls AS owner_bypass_rls
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN pg_roles o ON o.oid = p.proowner
WHERE n.nspname IN ('aegis', 'aegis_authority') AND p.prosecdef
ORDER BY 2;

-- 4. Owners of the definers, summarised by owner, so the administrator role does not need to be named in advance.
SELECT 'definer_owner' AS kind, o.rolname AS owner, o.rolsuper AS owner_superuser, o.rolbypassrls AS owner_bypass_rls,
       count(*) AS definer_count
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN pg_roles o ON o.oid = p.proowner
WHERE n.nspname IN ('aegis', 'aegis_authority') AND p.prosecdef
GROUP BY o.rolname, o.rolsuper, o.rolbypassrls
ORDER BY 2;

ROLLBACK;
