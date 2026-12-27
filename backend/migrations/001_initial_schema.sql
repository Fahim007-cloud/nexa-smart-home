-- NEXA Smart Home F5.1 persistent PostgreSQL schema.
-- Target: Supabase Free PostgreSQL (any PostgreSQL 14+ instance works).
-- Safe to run more than once: every object uses IF NOT EXISTS.
-- Run this from the Supabase SQL Editor or with the backend migration runner
-- using a server-side connection string. Never expose database credentials to
-- the frontend.

CREATE TABLE IF NOT EXISTS nexa_activity_events (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL,
  type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL DEFAULT '',
  room TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nexa_activity_timestamp
  ON nexa_activity_events (timestamp DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_nexa_activity_type
  ON nexa_activity_events (type);

CREATE TABLE IF NOT EXISTS nexa_automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  trigger JSONB NOT NULL,
  conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  last_executed TIMESTAMPTZ NULL,
  last_result TEXT NULL,
  cooldown_seconds INTEGER NOT NULL DEFAULT 5
    CONSTRAINT nexa_automations_cooldown_check CHECK (cooldown_seconds >= 0 AND cooldown_seconds <= 3600),
  last_time_key TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT nexa_automations_last_result_check
    CHECK (last_result IS NULL OR last_result IN ('success', 'failed', 'skipped'))
);

CREATE INDEX IF NOT EXISTS idx_nexa_automations_sort
  ON nexa_automations (sort_order, created_at);

CREATE TABLE IF NOT EXISTS nexa_schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  light_id TEXT NOT NULL,
  light_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL
    CONSTRAINT nexa_schedules_action_check CHECK (action IN ('on', 'off')),
  time TEXT NOT NULL,
  days JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  last_run_key TEXT NULL,
  last_run_at TIMESTAMPTZ NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nexa_schedules_light
  ON nexa_schedules (light_id);

CREATE TABLE IF NOT EXISTS nexa_manual_overrides (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL DEFAULT '',
  automation_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_nexa_overrides_entity
  ON nexa_manual_overrides (entity_id);

CREATE INDEX IF NOT EXISTS idx_nexa_overrides_until
  ON nexa_manual_overrides (until);

CREATE TABLE IF NOT EXISTS nexa_automation_history (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL,
  automation_id TEXT NOT NULL,
  automation_name TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL,
  result TEXT NOT NULL
    CONSTRAINT nexa_history_result_check CHECK (result IN ('success', 'failed', 'skipped')),
  message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nexa_history_timestamp
  ON nexa_automation_history (timestamp DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_nexa_history_automation
  ON nexa_automation_history (automation_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS nexa_energy_samples (
  id BIGSERIAL PRIMARY KEY,
  entity_id TEXT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT nexa_energy_samples_entity_timestamp_key UNIQUE (entity_id, timestamp)
);

CREATE INDEX IF NOT EXISTS idx_nexa_energy_timestamp
  ON nexa_energy_samples (timestamp DESC);

CREATE TABLE IF NOT EXISTS nexa_light_timers (
  id TEXT PRIMARY KEY,
  light_id TEXT NOT NULL,
  light_name TEXT NOT NULL DEFAULT '',
  room TEXT NOT NULL DEFAULT '',
  delay_minutes INTEGER NOT NULL
    CONSTRAINT nexa_timers_delay_check CHECK (delay_minutes >= 1 AND delay_minutes <= 1440),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  triggered_at TIMESTAMPTZ NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nexa_timers_light
  ON nexa_light_timers (light_id);
