-- P8 Phase B1.6 qualification: migration 037. Additive. Migrations 001-036 are not changed.
--
-- Migrations 016 and 017 granted the API login (aegis_app) SELECT and INSERT on the three agent event tables and USAGE on their identity
-- sequences. Migration 018 already revoked every table privilege on these tables from aegis_app, and migrations 018, 021, 022 and 028
-- moved every policy on them to the orchestrator, operator and gateway roles. The table revoke below is therefore a restatement, kept so
-- that the intent is explicit and independent of 018. The effective change is the sequence revoke: before this migration, aegis_app could
-- call nextval on sequences shared across tenants (a cross-tenant volume signal and a way to consume identities). The API process never
-- writes these tables. Workload-role grants from migration 018 are unchanged.

REVOKE SELECT, INSERT ON aegis.agent_execution_events, aegis.agent_message_events, aegis.agent_outbox_actions FROM aegis_app;
REVOKE USAGE ON SEQUENCE aegis.agent_execution_events_event_id_seq, aegis.agent_message_events_event_id_seq,
  aegis.agent_outbox_actions_action_id_seq FROM aegis_app;
