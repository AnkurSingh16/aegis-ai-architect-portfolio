-- P8 Phase B1.6 qualification: migration 037. Additive. Migrations 001-036 are not changed.
--
-- Migrations 016 and 017 granted the API login (aegis_app) SELECT and INSERT on the three agent event tables and USAGE on their identity
-- sequences. Migrations 018, 021, 022 and 028 then moved every policy on these tables to the orchestrator, operator and gateway roles, so
-- aegis_app has no policy that admits any row of them. The API process never writes these tables: no module it imports writes them. The
-- remaining grant still let aegis_app call nextval on sequences that are shared across tenants (a cross-tenant volume signal and a way to
-- consume identities) and let it attempt table reads and inserts that no policy can permit. Revoke it. Workload roles keep their grants
-- from migration 018.

REVOKE SELECT, INSERT ON aegis.agent_execution_events, aegis.agent_message_events, aegis.agent_outbox_actions FROM aegis_app;
REVOKE USAGE ON SEQUENCE aegis.agent_execution_events_event_id_seq, aegis.agent_message_events_event_id_seq,
  aegis.agent_outbox_actions_action_id_seq FROM aegis_app;
