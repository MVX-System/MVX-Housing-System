-- PR-10K PROD migration proposal — NOT EXECUTED by R8.
-- Add new external import audit entities only; never alter existing readings/meters.
-- Requires standalone PROD D1 backup and schema review before approval.
CREATE TABLE IF NOT EXISTS water_external_import_batches (
  batch_id TEXT PRIMARY KEY NOT NULL,
  reporting_period_id INTEGER NOT NULL REFERENCES water_reporting_periods(id) ON DELETE RESTRICT,
  initiated_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_sha256 TEXT NOT NULL CHECK (length(source_sha256) = 64),
  preview_sha256 TEXT NOT NULL CHECK (length(preview_sha256) = 64),
  status TEXT NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared','committed','cancelled','expired')),
  source_positions INTEGER NOT NULL CHECK (source_positions BETWEEN 1 AND 1000),
  approved_count INTEGER CHECK(approved_count IS NULL OR approved_count BETWEEN 0 AND 500),
  inserted_count INTEGER CHECK(inserted_count IS NULL OR inserted_count BETWEEN 0 AND 500),
  committed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_water_external_import_batches_period
ON water_external_import_batches(reporting_period_id, status);
CREATE TABLE IF NOT EXISTS water_external_import_items (
  batch_id TEXT NOT NULL REFERENCES water_external_import_batches(batch_id) ON DELETE RESTRICT,
  source_ordinal INTEGER NOT NULL CHECK(source_ordinal BETWEEN 0 AND 999),
  meter_id INTEGER REFERENCES water_meters(id) ON DELETE RESTRICT,
  reading_milli INTEGER CHECK(reading_milli IS NULL OR reading_milli >= 0),
  state TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  previous_reading_id INTEGER REFERENCES water_meter_readings(id) ON DELETE RESTRICT,
  previous_reading_milli INTEGER,
  inserted_reading_id INTEGER REFERENCES water_meter_readings(id) ON DELETE RESTRICT,
  PRIMARY KEY(batch_id, source_ordinal)
);
CREATE INDEX IF NOT EXISTS idx_water_external_import_items_meter
ON water_external_import_items(meter_id);
CREATE TABLE IF NOT EXISTS water_external_import_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL REFERENCES water_external_import_batches(batch_id) ON DELETE RESTRICT,
  actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_kind TEXT NOT NULL,
  count_affected INTEGER NOT NULL CHECK(count_affected >= 0),
  reason_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_water_external_import_events_batch
ON water_external_import_events(batch_id, created_at);
