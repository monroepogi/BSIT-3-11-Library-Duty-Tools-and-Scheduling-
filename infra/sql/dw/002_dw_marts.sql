-- VITS OLAP Materialized Views / Data Marts (Phase 2)
-- Refreshed concurrently after every successful ETL batch.
-- Each MV defines a UNIQUE INDEX so REFRESH MATERIALIZED VIEW CONCURRENTLY succeeds cleanly.

-- 1. Student & Semester Duty Compliance Mart
CREATE MATERIALIZED VIEW IF NOT EXISTS dw.mv_compliance_by_student_semester AS
SELECT
  sem.semester_id,
  sem.name AS semester_name,
  u.user_id,
  u.university_id,
  u.full_name,
  u.department,
  sem.semester_required_hours AS required_hours,
  ROUND(COALESCE(SUM(f.rendered_minutes), 0)::NUMERIC / 60.0, 2)::DOUBLE PRECISION AS rendered_hours,
  CASE
    WHEN sem.semester_required_hours > 0 THEN
      LEAST(
        100,
        ROUND((COALESCE(SUM(f.rendered_minutes), 0)::NUMERIC / 60.0) / sem.semester_required_hours * 100.0, 1)
      )::DOUBLE PRECISION
    ELSE 0::DOUBLE PRECISION
  END AS completion_pct,
  COUNT(f.shift_id)::INTEGER AS total_shifts,
  COUNT(f.shift_id) FILTER (WHERE f.is_missed)::INTEGER AS missed_shifts,
  COUNT(f.shift_id) FILTER (WHERE f.is_signed_off)::INTEGER AS signed_off_shifts
FROM dw.dim_semester sem
CROSS JOIN dw.dim_user u
LEFT JOIN dw.fact_shift f
  ON f.semester_key = sem.semester_key
  AND f.user_key = u.user_key
WHERE u.is_current = TRUE
  AND u.role = 'student'
  AND u.active = TRUE
GROUP BY
  sem.semester_id,
  sem.name,
  sem.semester_required_hours,
  u.user_id,
  u.university_id,
  u.full_name,
  u.department
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_mv_compliance_pk
  ON dw.mv_compliance_by_student_semester (semester_id, user_id);

-- 2. Section Daily & Time-Series Operational Mart
CREATE MATERIALIZED VIEW IF NOT EXISTS dw.mv_section_daily AS
WITH shift_agg AS (
  SELECT
    f.date_key,
    f.section_key,
    COUNT(*)::INTEGER AS total_shifts,
    ROUND(COALESCE(SUM(f.rendered_minutes), 0)::NUMERIC / 60.0, 2)::DOUBLE PRECISION AS rendered_hours,
    COUNT(*) FILTER (WHERE f.verification_status = 'verified')::INTEGER AS verified_shifts,
    COUNT(*) FILTER (WHERE f.verification_status = 'flagged')::INTEGER AS flagged_shifts,
    COUNT(*) FILTER (WHERE f.is_missed)::INTEGER AS missed_shifts
  FROM dw.fact_shift f
  GROUP BY f.date_key, f.section_key
),
disc_agg AS (
  SELECT
    fd.date_key,
    fd.section_key,
    COUNT(*)::INTEGER AS total_discrepancies,
    COUNT(*) FILTER (WHERE fd.status = 'open')::INTEGER AS open_discrepancies
  FROM dw.fact_discrepancy fd
  WHERE fd.section_key IS NOT NULL
  GROUP BY fd.date_key, fd.section_key
),
keys AS (
  SELECT date_key, section_key FROM shift_agg
  UNION
  SELECT date_key, section_key FROM disc_agg
)
SELECT
  k.date_key,
  d.full_date,
  d.year,
  d.month,
  d.iso_week,
  sec.section_id,
  sec.name AS section_name,
  COALESCE(s.total_shifts, 0)::INTEGER AS total_shifts,
  COALESCE(s.rendered_hours, 0)::DOUBLE PRECISION AS rendered_hours,
  COALESCE(s.verified_shifts, 0)::INTEGER AS verified_shifts,
  COALESCE(s.flagged_shifts, 0)::INTEGER AS flagged_shifts,
  COALESCE(s.missed_shifts, 0)::INTEGER AS missed_shifts,
  COALESCE(da.open_discrepancies, 0)::INTEGER AS open_discrepancies,
  COALESCE(da.total_discrepancies, 0)::INTEGER AS total_discrepancies
FROM keys k
JOIN dw.dim_date d ON d.date_key = k.date_key
JOIN dw.dim_section sec ON sec.section_key = k.section_key
LEFT JOIN shift_agg s ON s.date_key = k.date_key AND s.section_key = k.section_key
LEFT JOIN disc_agg da ON da.date_key = k.date_key AND da.section_key = k.section_key
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_mv_section_daily_pk
  ON dw.mv_section_daily (date_key, section_id);

-- 3. Swap & Leave Request Funnel Mart
CREATE MATERIALIZED VIEW IF NOT EXISTS dw.mv_request_funnel AS
SELECT
  sem.semester_id,
  sem.name AS semester_name,
  fr.request_kind,
  fr.status,
  COUNT(*)::INTEGER AS request_count,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY fr.minutes_to_endorse)::NUMERIC, 1)::DOUBLE PRECISION
    AS median_endorse_minutes,
  ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY fr.minutes_to_decide)::NUMERIC, 1)::DOUBLE PRECISION
    AS median_decide_minutes
FROM dw.fact_request fr
JOIN dw.dim_semester sem ON sem.semester_key = fr.semester_key
GROUP BY sem.semester_id, sem.name, fr.request_kind, fr.status
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_mv_request_funnel_pk
  ON dw.mv_request_funnel (semester_id, request_kind, status);

-- 4. Visitor, Baggage & Paper Loan Traffic Heatmap Mart
CREATE MATERIALIZED VIEW IF NOT EXISTS dw.mv_visitor_traffic AS
SELECT
  sec.section_id,
  sec.name AS section_name,
  fv.activity_type,
  fv.day_of_week,
  fv.event_hour,
  COUNT(*)::INTEGER AS entry_count,
  ROUND(AVG(fv.duration_minutes)::NUMERIC, 1)::DOUBLE PRECISION AS avg_duration_minutes
FROM dw.fact_visitor_activity fv
JOIN dw.dim_section sec ON sec.section_key = fv.section_key
WHERE fv.is_soft_deleted = FALSE
GROUP BY sec.section_id, sec.name, fv.activity_type, fv.day_of_week, fv.event_hour
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_mv_visitor_traffic_pk
  ON dw.mv_visitor_traffic (section_id, activity_type, day_of_week, event_hour);

-- 5. Attendance Integrity & Discrepancy Mart
CREATE MATERIALIZED VIEW IF NOT EXISTS dw.mv_attendance_integrity AS
SELECT
  fd.date_key,
  d.full_date,
  COALESCE(fd.oic_name, 'Unassigned') AS oic_label,
  fd.type,
  fd.severity,
  COUNT(*)::INTEGER AS total_count,
  COUNT(*) FILTER (WHERE fd.status = 'open')::INTEGER AS open_count,
  COUNT(*) FILTER (WHERE fd.status = 'resolved')::INTEGER AS resolved_count,
  ROUND(AVG(fd.minutes_to_resolve)::NUMERIC, 1)::DOUBLE PRECISION AS avg_resolve_minutes
FROM dw.fact_discrepancy fd
JOIN dw.dim_date d ON d.date_key = fd.date_key
GROUP BY fd.date_key, d.full_date, COALESCE(fd.oic_name, 'Unassigned'), fd.type, fd.severity
WITH DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dw_mv_attendance_integrity_pk
  ON dw.mv_attendance_integrity (date_key, oic_label, type, severity);

-- Lock down materialized views from client roles
DO $$
DECLARE
  mv_name TEXT;
BEGIN
  FOREACH mv_name IN ARRAY ARRAY[
    'mv_compliance_by_student_semester',
    'mv_section_daily',
    'mv_request_funnel',
    'mv_visitor_traffic',
    'mv_attendance_integrity'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON dw.%I FROM PUBLIC;', mv_name);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON dw.%I FROM anon;', mv_name);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON dw.%I FROM authenticated;', mv_name);
    END IF;
  END LOOP;
END
$$;
