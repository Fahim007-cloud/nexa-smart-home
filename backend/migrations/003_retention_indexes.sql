-- NEXA Smart Home F5.2 retention cleanup indexes.
-- These indexes support bounded deletes of records older than a cutoff.
-- Safe to run more than once with IF NOT EXISTS.
-- Run after 001_initial_schema.sql in the Supabase SQL Editor or migration runner.

CREATE INDEX IF NOT EXISTS idx_nexa_activity_cleanup
  ON nexa_activity_events (timestamp ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_nexa_history_cleanup
  ON nexa_automation_history (timestamp ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_nexa_energy_cleanup
  ON nexa_energy_samples (timestamp ASC, id ASC);
