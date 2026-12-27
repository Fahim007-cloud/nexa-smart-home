-- NEXA Smart Home F5.1 Supabase row-level security hardening.
-- Run this after 001_initial_schema.sql in Supabase (SQL Editor or migration runner).
-- The backend connects with a server-side database role and does not use the
-- browser anon key. No anon/authenticated policies are created, so browser or
-- public API roles cannot read or write NEXA tables directly.
-- This file is skipped only when a local test database (for example pg-mem)
-- does not support row-level security. Real Supabase deployments must apply it.

ALTER TABLE nexa_activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_automations ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_manual_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_automation_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_energy_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexa_light_timers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE nexa_activity_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_automations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_schedules FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_manual_overrides FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_automation_history FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_energy_samples FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE nexa_light_timers FROM PUBLIC, anon, authenticated;

REVOKE ALL ON SEQUENCE nexa_energy_samples_id_seq FROM PUBLIC, anon, authenticated;
