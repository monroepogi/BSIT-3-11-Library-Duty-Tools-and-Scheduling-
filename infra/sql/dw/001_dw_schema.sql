-- VITS Data Warehouse (OLAP) Star Schema (Phase 1)
-- Lives in dedicated `dw` schema (isolated from operational `public` tables and PostgREST).
-- Fed exclusively by tools/etl-warehouse.mjs with zero client exposure.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS dw;
REVOKE ALL ON SCHEMA dw FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA dw FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA dw FROM authenticated;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS dw.dw_schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- Dimensions
-- =============================================================================

CREATE TABLE IF NOT EXISTS dw.dim_date (
  date_key INTEGER PRIMARY KEY,
  full_date DATE NOT NULL UNIQUE,
  year SMALLINT NOT NULL,
  quarter SMALLINT NOT NULL,
  month SMALLINT NOT NULL,
  month_name TEXT NOT NULL,
  iso_week SMALLINT NOT NULL,
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  day_name TEXT NOT NULL,
  is_weekend BOOLEAN NOT NULL,
  semester_id TEXT,
  semester_name TEXT
);

-- Pre-populate 2026-01-01 through 2030-12-31
INSERT INTO dw.dim_date (
  date_key, full_date, year, quarter, month, month_name,
  iso_week, day_of_week, day_name, is_weekend
)
SELECT
  TO_CHAR(d, 'YYYYMMDD')::INTEGER AS date_key,
  d::DATE AS full_date,
  EXTRACT(YEAR FROM d)::SMALLINT AS year,
  EXTRACT(QUARTER FROM d)::SMALLINT AS quarter,
  EXTRACT(MONTH FROM d)::SMALLINT AS month,
  TRIM(TO_CHAR(d, 'Mon')) AS month_name,
  EXTRACT(WEEK FROM d)::SMALLINT AS iso_week,
  EXTRACT(DOW FROM d)::SMALLINT AS day_of_week,
  TRIM(TO_CHAR(d, 'Dy')) AS day_name,
  (EXTRACT(DOW FROM d) IN (0, 6)) AS is_weekend
FROM generate_series('2026-01-01'::DATE, '2030-12-31'::DATE, INTERVAL '1 day') AS g(d)
ON CONFLICT (date_key) DO NOTHING;

-- Type 2 Slowly Changing Dimension for users (zero PII: no email, no password_hash)
CREATE TABLE IF NOT EXISTS dw.dim_user (
  user_key BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id TEXT NOT NULL,
  university_id TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL,
  department TEXT NOT NULL,
  active BOOLEAN NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_to TIMESTAMPTZ,
  is_current BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_dim_user_current
  ON dw.dim_user (user_id) WHERE is_current = TRUE;
CREATE INDEX IF NOT EXISTS idx_dw_dim_user_id_all
  ON dw.dim_user (user_id);

CREATE TABLE IF NOT EXISTS dw.dim_section (
  section_key BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  section_id TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  location TEXT NOT NULL,
  oic_user_id TEXT,
  oic_name TEXT,
  active BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dw.dim_semester (
  semester_key BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  semester_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  is_active BOOLEAN NOT NULL,
  weekly_max_hours INTEGER NOT NULL DEFAULT 12,
  semester_required_hours INTEGER NOT NULL DEFAULT 90,
  semester_max_hours INTEGER NOT NULL DEFAULT 120,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- Fact Tables
-- =============================================================================

CREATE TABLE IF NOT EXISTS dw.fact_shift (
  shift_id TEXT PRIMARY KEY,
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  semester_key BIGINT NOT NULL REFERENCES dw.dim_semester(semester_key),
  section_key BIGINT NOT NULL REFERENCES dw.dim_section(section_key),
  user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  role_in_shift TEXT NOT NULL,
  status TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  scheduled_minutes INTEGER NOT NULL CHECK (scheduled_minutes >= 0),
  rendered_minutes INTEGER NOT NULL CHECK (rendered_minutes >= 0),
  late_minutes INTEGER NOT NULL CHECK (late_minutes >= 0),
  is_missed BOOLEAN NOT NULL DEFAULT FALSE,
  is_signed_off BOOLEAN NOT NULL DEFAULT FALSE,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_shift_date_key ON dw.fact_shift (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_shift_semester_key ON dw.fact_shift (semester_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_shift_section_key ON dw.fact_shift (section_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_shift_user_key ON dw.fact_shift (user_key);

CREATE TABLE IF NOT EXISTS dw.fact_attendance_scan (
  attendance_id TEXT PRIMARY KEY,
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  section_key BIGINT NOT NULL REFERENCES dw.dim_section(section_key),
  student_user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  oic_user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  shift_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('IN', 'OUT')),
  oic_ts TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL,
  sync_latency_ms BIGINT NOT NULL,
  clock_drift_ms BIGINT NOT NULL CHECK (clock_drift_ms >= 0),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_att_date_key ON dw.fact_attendance_scan (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_att_section_key ON dw.fact_attendance_scan (section_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_att_student_key ON dw.fact_attendance_scan (student_user_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_att_oic_key ON dw.fact_attendance_scan (oic_user_key);

CREATE TABLE IF NOT EXISTS dw.fact_task (
  task_id TEXT PRIMARY KEY,
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  section_key BIGINT NOT NULL REFERENCES dw.dim_section(section_key),
  assigned_user_key BIGINT REFERENCES dw.dim_user(user_key),
  created_by_user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  shift_id TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  completion_minutes INTEGER CHECK (completion_minutes IS NULL OR completion_minutes >= 0),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_task_date_key ON dw.fact_task (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_task_section_key ON dw.fact_task (section_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_task_assigned_key ON dw.fact_task (assigned_user_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_task_created_by_key ON dw.fact_task (created_by_user_key);

CREATE TABLE IF NOT EXISTS dw.fact_request (
  request_key_id TEXT PRIMARY KEY,
  request_kind TEXT NOT NULL CHECK (request_kind IN ('swap', 'leave')),
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  semester_key BIGINT NOT NULL REFERENCES dw.dim_semester(semester_key),
  section_key BIGINT NOT NULL REFERENCES dw.dim_section(section_key),
  requester_user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  status TEXT NOT NULL,
  leave_type TEXT,
  minutes_to_endorse INTEGER CHECK (minutes_to_endorse IS NULL OR minutes_to_endorse >= 0),
  minutes_to_decide INTEGER CHECK (minutes_to_decide IS NULL OR minutes_to_decide >= 0),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_req_date_key ON dw.fact_request (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_req_semester_key ON dw.fact_request (semester_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_req_section_key ON dw.fact_request (section_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_req_requester_key ON dw.fact_request (requester_user_key);

CREATE TABLE IF NOT EXISTS dw.fact_visitor_activity (
  activity_key_id TEXT PRIMARY KEY,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('visitor', 'baggage', 'paper_loan')),
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  section_key BIGINT NOT NULL REFERENCES dw.dim_section(section_key),
  event_hour SMALLINT NOT NULL CHECK (event_hour BETWEEN 0 AND 23),
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes >= 0),
  status TEXT NOT NULL,
  is_soft_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_vis_date_key ON dw.fact_visitor_activity (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_vis_section_key ON dw.fact_visitor_activity (section_key);

CREATE TABLE IF NOT EXISTS dw.fact_discrepancy (
  discrepancy_id TEXT PRIMARY KEY,
  date_key INTEGER NOT NULL REFERENCES dw.dim_date(date_key),
  user_key BIGINT NOT NULL REFERENCES dw.dim_user(user_key),
  section_key BIGINT REFERENCES dw.dim_section(section_key),
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  oic_name TEXT,
  minutes_to_resolve INTEGER CHECK (minutes_to_resolve IS NULL OR minutes_to_resolve >= 0),
  loaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dw_fact_disc_date_key ON dw.fact_discrepancy (date_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_disc_user_key ON dw.fact_discrepancy (user_key);
CREATE INDEX IF NOT EXISTS idx_dw_fact_disc_section_key ON dw.fact_discrepancy (section_key);

-- =============================================================================
-- ETL Audit & Watermark Control Tables
-- =============================================================================

CREATE TABLE IF NOT EXISTS dw.etl_runs (
  run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'failed_quality')),
  mode TEXT NOT NULL CHECK (mode IN ('incremental', 'full', 'dry_run')),
  reload_since DATE,
  source_target TEXT NOT NULL,
  warehouse_target TEXT NOT NULL,
  rows_extracted JSONB NOT NULL DEFAULT '{}'::jsonb,
  rows_loaded JSONB NOT NULL DEFAULT '{}'::jsonb,
  quality_checks JSONB NOT NULL DEFAULT '[]'::jsonb,
  error TEXT
);

CREATE TABLE IF NOT EXISTS dw.etl_watermarks (
  source_table TEXT PRIMARY KEY,
  last_loaded_at TIMESTAMPTZ NOT NULL,
  last_run_id UUID REFERENCES dw.etl_runs(run_id) ON DELETE SET NULL
);

-- =============================================================================
-- Defense-in-depth RLS & Revocation
-- =============================================================================

DO $$
DECLARE
  tbl RECORD;
BEGIN
  FOR tbl IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'dw'
  LOOP
    EXECUTE format('ALTER TABLE dw.%I ENABLE ROW LEVEL SECURITY;', tbl.tablename);
    EXECUTE format('ALTER TABLE dw.%I FORCE ROW LEVEL SECURITY;', tbl.tablename);
    EXECUTE format('REVOKE ALL ON TABLE dw.%I FROM PUBLIC;', tbl.tablename);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE dw.%I FROM anon;', tbl.tablename);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE dw.%I FROM authenticated;', tbl.tablename);
    END IF;
  END LOOP;
END
$$;
