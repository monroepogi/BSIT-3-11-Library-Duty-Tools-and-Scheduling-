import { createTargetPool, loadEnvFile } from './db-common.mjs';
import {
  computeAttendanceMeasures,
  computeDurationMinutes,
  computeShiftMeasures,
  diffUserScd2,
  evaluateQualityChecks,
  toLibraryDateParts,
} from './etl/transforms.mjs';

loadEnvFile();

const argv = process.argv.slice(2);
const isFull = argv.includes('--full');
const isDryRun = argv.includes('--dry-run');
const sinceArg = argv.find((a) => a.startsWith('--since='))?.split('=')[1] ?? null;
const warehouseTarget = (
  argv.find((a) => a.startsWith('--target='))?.split('=')[1] ??
  process.env['DW_TARGET'] ??
  'backup'
)
  .trim()
  .toLowerCase();

const reloadDays = Math.max(1, Number(process.env['ETL_RELOAD_DAYS'] ?? 14) || 14);
const timeZone = (process.env['LIBRARY_TIMEZONE'] ?? 'Asia/Manila').trim() || 'Asia/Manila';

const primaryUrl = (process.env['DATABASE_URL_PRIMARY'] ?? '').trim();
const backupUrl = (process.env['DATABASE_URL_BACKUP'] ?? '').trim();
const warehouseUrl = warehouseTarget === 'primary' ? primaryUrl : backupUrl;

if (!warehouseUrl) {
  console.error(
    `Missing warehouse Postgres URI for DW_TARGET=${warehouseTarget}. Set DATABASE_URL_${warehouseTarget.toUpperCase()} in .env.`,
  );
  process.exit(1);
}
if (!primaryUrl && !backupUrl) {
  console.error('Neither DATABASE_URL_PRIMARY nor DATABASE_URL_BACKUP is set.');
  process.exit(1);
}

function computeReloadSinceIso() {
  if (isFull) return null;
  if (sinceArg && /^\d{4}-\d{2}-\d{2}$/.test(sinceArg)) {
    return sinceArg;
  }
  const sinceDate = new Date(Date.now() - reloadDays * 86_400_000);
  return toLibraryDateParts(sinceDate, timeZone).isoDate;
}

async function extractFromOltp(reloadSince) {
  const candidates = [];
  if (primaryUrl) candidates.push({ name: 'primary', url: primaryUrl });
  if (backupUrl && backupUrl !== primaryUrl) candidates.push({ name: 'backup', url: backupUrl });

  let lastErr = null;
  for (const cand of candidates) {
    const pool = createTargetPool(cand.url);
    try {
      const shiftSql = reloadSince
        ? `SELECT * FROM public.shifts WHERE shift_date >= $1::date ORDER BY starts_at ASC`
        : `SELECT * FROM public.shifts ORDER BY starts_at ASC`;
      const shiftParams = reloadSince ? [reloadSince] : [];

      const attSql = reloadSince
        ? `SELECT * FROM public.attendance WHERE oic_ts >= ($1::date - INTERVAL '1 day')`
        : `SELECT * FROM public.attendance`;

      const visSql = reloadSince
        ? `SELECT * FROM public.visitor_logs WHERE log_date >= $1::date`
        : `SELECT * FROM public.visitor_logs`;
      const bagSql = reloadSince
        ? `SELECT * FROM public.baggage_records WHERE log_date >= $1::date`
        : `SELECT * FROM public.baggage_records`;
      const papSql = reloadSince
        ? `SELECT * FROM public.paper_loans WHERE log_date >= $1::date`
        : `SELECT * FROM public.paper_loans`;

      const discSql = reloadSince
        ? `SELECT * FROM public.discrepancies WHERE occurred_at >= ($1::date - INTERVAL '1 day')`
        : `SELECT * FROM public.discrepancies`;

      const [
        usersRes,
        sectionsRes,
        semestersRes,
        hourCapsRes,
        shiftsRes,
        allShiftsLookupRes,
        attRes,
        tasksRes,
        swapsRes,
        leavesRes,
        visRes,
        bagRes,
        papRes,
        discRes,
      ] = await Promise.all([
        pool.query('SELECT id, university_id, full_name, role, department, active FROM public.users'),
        pool.query('SELECT id, code, name, location, oic_user_id, active FROM public.sections'),
        pool.query('SELECT id, name, start_date, end_date, is_active FROM public.semesters'),
        pool.query(
          'SELECT semester_id, weekly_max_hours, semester_required_hours, semester_max_hours FROM public.hour_caps',
        ),
        pool.query(shiftSql, shiftParams),
        pool.query('SELECT id, section_id, shift_date, starts_at FROM public.shifts'),
        pool.query(attSql, shiftParams),
        pool.query('SELECT * FROM public.tasks'),
        pool.query('SELECT * FROM public.swap_requests'),
        pool.query('SELECT * FROM public.leave_requests'),
        pool.query(visSql, shiftParams),
        pool.query(bagSql, shiftParams),
        pool.query(papSql, shiftParams),
        pool.query(discSql, shiftParams),
      ]);

      return {
        sourceTarget: cand.name,
        data: {
          users: usersRes.rows,
          sections: sectionsRes.rows,
          semesters: semestersRes.rows,
          hourCaps: hourCapsRes.rows,
          shifts: shiftsRes.rows,
          allShiftsLookup: allShiftsLookupRes.rows,
          attendance: attRes.rows,
          tasks: tasksRes.rows,
          swaps: swapsRes.rows,
          leaves: leavesRes.rows,
          visitors: visRes.rows,
          baggage: bagRes.rows,
          paperLoans: papRes.rows,
          discrepancies: discRes.rows,
        },
      };
    } catch (err) {
      lastErr = err;
      console.warn(
        `[etl] Extract from ${cand.name} failed (${err instanceof Error ? err.message : String(err)}); trying next source if available.`,
      );
    } finally {
      await pool.end();
    }
  }
  throw lastErr ?? new Error('Unable to extract from any OLTP database.');
}

async function ensureDateRow(client, value) {
  const parts = toLibraryDateParts(value, timeZone);
  await client.query(
    `INSERT INTO dw.dim_date (
       date_key, full_date, year, quarter, month, month_name,
       iso_week, day_of_week, day_name, is_weekend
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (date_key) DO NOTHING`,
    [
      parts.dateKey,
      parts.isoDate,
      parts.year,
      parts.quarter,
      parts.month,
      parts.monthName,
      parts.isoWeek,
      parts.dayOfWeek,
      parts.dayName,
      parts.isWeekend,
    ],
  );
  return parts;
}

const MART_VIEWS = [
  'dw.mv_compliance_by_student_semester',
  'dw.mv_section_daily',
  'dw.mv_request_funnel',
  'dw.mv_visitor_traffic',
  'dw.mv_attendance_integrity',
];

const reloadSince = computeReloadSinceIso();
const runMode = isDryRun ? 'dry_run' : isFull ? 'full' : 'incremental';

const extracted = await extractFromOltp(reloadSince);
const { data, sourceTarget } = extracted;

const rowsExtracted = {
  users: data.users.length,
  sections: data.sections.length,
  semesters: data.semesters.length,
  shifts: data.shifts.length,
  attendance: data.attendance.length,
  tasks: data.tasks.length,
  requests: data.swaps.length + data.leaves.length,
  visitor_activity: data.visitors.length + data.baggage.length + data.paperLoans.length,
  discrepancies: data.discrepancies.length,
};

if (isDryRun) {
  console.log('[etl] DRY RUN complete (no warehouse writes performed).');
  console.log(JSON.stringify({ runMode, sourceTarget, warehouseTarget, reloadSince, rowsExtracted }, null, 2));
  process.exit(0);
}

const dwPool = createTargetPool(warehouseUrl);
let runId = null;

try {
  const runInsert = await dwPool.query(
    `INSERT INTO dw.etl_runs (status, mode, reload_since, source_target, warehouse_target, rows_extracted)
     VALUES ('running', $1, $2::date, $3, $4, $5::jsonb)
     RETURNING run_id`,
    [runMode, reloadSince, sourceTarget, warehouseTarget, JSON.stringify(rowsExtracted)],
  );
  runId = runInsert.rows[0].run_id;

  const client = await dwPool.connect();
  const rowsLoaded = {
    dim_user_inserted: 0,
    dim_user_scd2_updates: 0,
    dim_section: 0,
    dim_semester: 0,
    fact_shift: 0,
    fact_attendance_scan: 0,
    fact_task: 0,
    fact_request: 0,
    fact_visitor_activity: 0,
    fact_discrepancy: 0,
  };

  try {
    await client.query('BEGIN');

    // 1. Load dim_semester (joined with hour_caps)
    const capBySem = new Map(data.hourCaps.map((c) => [c.semester_id, c]));
    const semesterKeyById = new Map();
    for (const sem of data.semesters) {
      const cap = capBySem.get(sem.id);
      const res = await client.query(
        `INSERT INTO dw.dim_semester (
           semester_id, name, start_date, end_date, is_active,
           weekly_max_hours, semester_required_hours, semester_max_hours, updated_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
         ON CONFLICT (semester_id) DO UPDATE SET
           name = EXCLUDED.name,
           start_date = EXCLUDED.start_date,
           end_date = EXCLUDED.end_date,
           is_active = EXCLUDED.is_active,
           weekly_max_hours = EXCLUDED.weekly_max_hours,
           semester_required_hours = EXCLUDED.semester_required_hours,
           semester_max_hours = EXCLUDED.semester_max_hours,
           updated_at = NOW()
         RETURNING semester_key`,
        [
          sem.id,
          sem.name,
          sem.start_date,
          sem.end_date,
          Boolean(sem.is_active),
          Number(cap?.weekly_max_hours ?? 12),
          Number(cap?.semester_required_hours ?? 90),
          Number(cap?.semester_max_hours ?? 120),
        ],
      );
      semesterKeyById.set(sem.id, res.rows[0].semester_key);
      rowsLoaded.dim_semester += 1;
    }

    // 2. Load dim_section
    const userNameById = new Map(data.users.map((u) => [u.id, u.full_name]));
    const sectionKeyById = new Map();
    const sectionKeyByName = new Map();
    for (const sec of data.sections) {
      const oicName = sec.oic_user_id ? (userNameById.get(sec.oic_user_id) ?? null) : null;
      const res = await client.query(
        `INSERT INTO dw.dim_section (
           section_id, code, name, location, oic_user_id, oic_name, active, updated_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
         ON CONFLICT (section_id) DO UPDATE SET
           code = EXCLUDED.code,
           name = EXCLUDED.name,
           location = EXCLUDED.location,
           oic_user_id = EXCLUDED.oic_user_id,
           oic_name = EXCLUDED.oic_name,
           active = EXCLUDED.active,
           updated_at = NOW()
         RETURNING section_key`,
        [sec.id, sec.code, sec.name, sec.location, sec.oic_user_id, oicName, Boolean(sec.active)],
      );
      const sectionKey = res.rows[0].section_key;
      sectionKeyById.set(sec.id, sectionKey);
      sectionKeyByName.set(sec.name, sectionKey);
      rowsLoaded.dim_section += 1;
    }

    // 3. Load dim_user (Type 2 SCD, no PII)
    const currentDimUsersRes = await client.query(
      `SELECT user_key, user_id, university_id, full_name, role, department, active
       FROM dw.dim_user WHERE is_current = TRUE`,
    );
    const existingByUserId = new Map(currentDimUsersRes.rows.map((r) => [r.user_id, r]));
    const userKeyById = new Map();

    for (const u of data.users) {
      const existing = existingByUserId.get(u.id);
      const { action } = diffUserScd2(existing, u);
      if (action === 'noop') {
        userKeyById.set(u.id, existing.user_key);
        continue;
      }
      if (action === 'update_scd2') {
        await client.query(
          `UPDATE dw.dim_user SET valid_to = NOW(), is_current = FALSE WHERE user_key = $1`,
          [existing.user_key],
        );
        rowsLoaded.dim_user_scd2_updates += 1;
      } else {
        rowsLoaded.dim_user_inserted += 1;
      }
      const inserted = await client.query(
        `INSERT INTO dw.dim_user (user_id, university_id, full_name, role, department, active, valid_from, is_current)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),TRUE)
         RETURNING user_key`,
        [u.id, u.university_id, u.full_name, u.role, u.department, Boolean(u.active)],
      );
      userKeyById.set(u.id, inserted.rows[0].user_key);
    }

    // 4. Load fact_shift
    const shiftLookup = new Map(data.allShiftsLookup.map((s) => [s.id, s]));
    for (const s of data.shifts) {
      const dateParts = await ensureDateRow(client, s.shift_date);
      const measures = computeShiftMeasures(s);
      await client.query(
        `INSERT INTO dw.fact_shift (
           shift_id, date_key, semester_key, section_key, user_key,
           role_in_shift, status, verification_status,
           scheduled_minutes, rendered_minutes, late_minutes,
           is_missed, is_signed_off, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
         ON CONFLICT (shift_id) DO UPDATE SET
           date_key = EXCLUDED.date_key,
           semester_key = EXCLUDED.semester_key,
           section_key = EXCLUDED.section_key,
           user_key = EXCLUDED.user_key,
           role_in_shift = EXCLUDED.role_in_shift,
           status = EXCLUDED.status,
           verification_status = EXCLUDED.verification_status,
           scheduled_minutes = EXCLUDED.scheduled_minutes,
           rendered_minutes = EXCLUDED.rendered_minutes,
           late_minutes = EXCLUDED.late_minutes,
           is_missed = EXCLUDED.is_missed,
           is_signed_off = EXCLUDED.is_signed_off,
           loaded_at = NOW()`,
        [
          s.id,
          dateParts.dateKey,
          semesterKeyById.get(s.semester_id),
          sectionKeyById.get(s.section_id),
          userKeyById.get(s.user_id),
          s.role_in_shift,
          s.status,
          s.verification_status,
          measures.scheduledMinutes,
          measures.renderedMinutes,
          measures.lateMinutes,
          measures.isMissed,
          measures.isSignedOff,
        ],
      );
      rowsLoaded.fact_shift += 1;
    }

    // 5. Load fact_attendance_scan
    for (const a of data.attendance) {
      const dateParts = await ensureDateRow(client, a.oic_ts);
      const { syncLatencyMs, clockDriftMs } = computeAttendanceMeasures(a);
      await client.query(
        `INSERT INTO dw.fact_attendance_scan (
           attendance_id, date_key, section_key, student_user_key, oic_user_key,
           shift_id, action, oic_ts, server_received_at, sync_latency_ms, clock_drift_ms, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
         ON CONFLICT (attendance_id) DO UPDATE SET
           sync_latency_ms = EXCLUDED.sync_latency_ms,
           clock_drift_ms = EXCLUDED.clock_drift_ms,
           loaded_at = NOW()`,
        [
          a.id,
          dateParts.dateKey,
          sectionKeyById.get(a.section_id),
          userKeyById.get(a.student_id),
          userKeyById.get(a.oic_id),
          a.shift_id,
          a.action,
          a.oic_ts,
          a.server_received_at,
          syncLatencyMs,
          clockDriftMs,
        ],
      );
      rowsLoaded.fact_attendance_scan += 1;
    }

    // 6. Load fact_task
    for (const t of data.tasks) {
      const parentShift = shiftLookup.get(t.shift_id);
      const dateRef = parentShift?.shift_date ?? t.completed_at ?? new Date();
      const dateParts = await ensureDateRow(client, dateRef);
      const completionMinutes = computeDurationMinutes(parentShift?.starts_at ?? null, t.completed_at);
      await client.query(
        `INSERT INTO dw.fact_task (
           task_id, date_key, section_key, assigned_user_key, created_by_user_key,
           shift_id, category, status, completion_minutes, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
         ON CONFLICT (task_id) DO UPDATE SET
           assigned_user_key = EXCLUDED.assigned_user_key,
           status = EXCLUDED.status,
           completion_minutes = EXCLUDED.completion_minutes,
           loaded_at = NOW()`,
        [
          t.id,
          dateParts.dateKey,
          sectionKeyById.get(t.section_id),
          t.assigned_to_user_id ? (userKeyById.get(t.assigned_to_user_id) ?? null) : null,
          userKeyById.get(t.created_by_user_id),
          t.shift_id,
          t.category,
          t.status,
          completionMinutes,
        ],
      );
      rowsLoaded.fact_task += 1;
    }

    // 7. Load fact_request (swap + leave)
    const unifiedRequests = [
      ...data.swaps.map((r) => ({ ...r, request_kind: 'swap', leave_type: null })),
      ...data.leaves.map((r) => ({ ...r, request_kind: 'leave' })),
    ];
    for (const r of unifiedRequests) {
      const dateParts = await ensureDateRow(client, r.created_at);
      const minutesToEndorse = computeDurationMinutes(r.created_at, r.endorsed_at);
      const minutesToDecide = computeDurationMinutes(r.endorsed_at ?? r.created_at, r.decided_at);
      await client.query(
        `INSERT INTO dw.fact_request (
           request_key_id, request_kind, date_key, semester_key, section_key,
           requester_user_key, status, leave_type, minutes_to_endorse, minutes_to_decide, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
         ON CONFLICT (request_key_id) DO UPDATE SET
           status = EXCLUDED.status,
           minutes_to_endorse = EXCLUDED.minutes_to_endorse,
           minutes_to_decide = EXCLUDED.minutes_to_decide,
           loaded_at = NOW()`,
        [
          `${r.request_kind}:${r.id}`,
          r.request_kind,
          dateParts.dateKey,
          semesterKeyById.get(r.semester_id),
          sectionKeyById.get(r.section_id),
          userKeyById.get(r.requester_user_id),
          r.status,
          r.leave_type ?? null,
          minutesToEndorse,
          minutesToDecide,
        ],
      );
      rowsLoaded.fact_request += 1;
    }

    // 8. Load fact_visitor_activity
    const visitorActivities = [
      ...data.visitors.map((v) => ({
        keyId: `visitor:${v.id}`,
        activityType: 'visitor',
        sectionId: v.section_id,
        startTs: v.checked_in_at,
        endTs: v.checked_out_at,
        status: v.checked_out_at ? 'checked_out' : 'inside',
        isSoftDeleted: Boolean(v.deleted_at),
      })),
      ...data.baggage.map((b) => ({
        keyId: `baggage:${b.id}`,
        activityType: 'baggage',
        sectionId: b.section_id,
        startTs: b.deposited_at,
        endTs: b.returned_at,
        status: b.status,
        isSoftDeleted: Boolean(b.deleted_at),
      })),
      ...data.paperLoans.map((p) => ({
        keyId: `paper_loan:${p.id}`,
        activityType: 'paper_loan',
        sectionId: p.section_id,
        startTs: p.borrowed_at,
        endTs: p.returned_at,
        status: p.status,
        isSoftDeleted: Boolean(p.deleted_at),
      })),
    ];

    for (const va of visitorActivities) {
      const dateParts = await ensureDateRow(client, va.startTs);
      const durationMinutes = computeDurationMinutes(va.startTs, va.endTs);
      await client.query(
        `INSERT INTO dw.fact_visitor_activity (
           activity_key_id, activity_type, date_key, section_key,
           event_hour, day_of_week, duration_minutes, status, is_soft_deleted, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
         ON CONFLICT (activity_key_id) DO UPDATE SET
           duration_minutes = EXCLUDED.duration_minutes,
           status = EXCLUDED.status,
           is_soft_deleted = EXCLUDED.is_soft_deleted,
           loaded_at = NOW()`,
        [
          va.keyId,
          va.activityType,
          dateParts.dateKey,
          sectionKeyById.get(va.sectionId),
          dateParts.hour,
          dateParts.dayOfWeek,
          durationMinutes,
          va.status,
          va.isSoftDeleted,
        ],
      );
      rowsLoaded.fact_visitor_activity += 1;
    }

    // 9. Load fact_discrepancy
    for (const d of data.discrepancies) {
      const dateParts = await ensureDateRow(client, d.occurred_at);
      const linkedShift = d.shift_id ? shiftLookup.get(d.shift_id) : undefined;
      const sectionKey =
        (linkedShift ? sectionKeyById.get(linkedShift.section_id) : null) ??
        (d.section_name ? (sectionKeyByName.get(d.section_name) ?? null) : null);
      const minutesToResolve = computeDurationMinutes(d.occurred_at, d.resolved_at);
      await client.query(
        `INSERT INTO dw.fact_discrepancy (
           discrepancy_id, date_key, user_key, section_key,
           type, severity, status, oic_name, minutes_to_resolve, loaded_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
         ON CONFLICT (discrepancy_id) DO UPDATE SET
           section_key = EXCLUDED.section_key,
           status = EXCLUDED.status,
           minutes_to_resolve = EXCLUDED.minutes_to_resolve,
           loaded_at = NOW()`,
        [
          d.id,
          dateParts.dateKey,
          userKeyById.get(d.user_id),
          sectionKey,
          d.type,
          d.severity,
          d.status,
          d.oic_name ?? null,
          minutesToResolve,
        ],
      );
      rowsLoaded.fact_discrepancy += 1;
    }

    // 10. Update watermarks
    const watermarkTables = [
      'users',
      'sections',
      'semesters',
      'shifts',
      'attendance',
      'tasks',
      'swap_requests',
      'leave_requests',
      'visitor_logs',
      'baggage_records',
      'paper_loans',
      'discrepancies',
    ];
    for (const tbl of watermarkTables) {
      await client.query(
        `INSERT INTO dw.etl_watermarks (source_table, last_loaded_at, last_run_id)
         VALUES ($1, NOW(), $2)
         ON CONFLICT (source_table) DO UPDATE SET
           last_loaded_at = NOW(),
           last_run_id = EXCLUDED.last_run_id`,
        [tbl, runId],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Refresh OLAP Materialized Views concurrently outside the transaction
  for (const mv of MART_VIEWS) {
    await dwPool.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY ${mv}`);
  }

  // Run SQL Data Quality Checks
  const dwShiftRes = reloadSince
    ? await dwPool.query(
        `SELECT count(*)::int AS cnt
         FROM dw.fact_shift fs
         JOIN dw.dim_date d ON d.date_key = fs.date_key
         WHERE d.full_date >= $1::date`,
        [reloadSince],
      )
    : await dwPool.query(`SELECT count(*)::int AS cnt FROM dw.fact_shift`);

  const anomalyRes = await dwPool.query(`
    SELECT
      (SELECT count(*)::int FROM dw.fact_shift WHERE scheduled_minutes < 0 OR rendered_minutes < 0) AS neg_dur,
      (SELECT count(*)::int FROM dw.fact_shift WHERE rendered_minutes > scheduled_minutes + 120) AS exc_dur,
      (
        SELECT count(*)::int
        FROM dw.fact_shift fs
        LEFT JOIN dw.dim_date d ON d.date_key = fs.date_key
        LEFT JOIN dw.dim_semester sem ON sem.semester_key = fs.semester_key
        LEFT JOIN dw.dim_section sec ON sec.section_key = fs.section_key
        LEFT JOIN dw.dim_user u ON u.user_key = fs.user_key
        WHERE d.date_key IS NULL OR sem.semester_key IS NULL OR sec.section_key IS NULL OR u.user_key IS NULL
      ) AS orphans
  `);

  const qa = evaluateQualityChecks({
    sourceShiftCount: data.shifts.length,
    dwShiftCount: dwShiftRes.rows[0].cnt,
    orphanFactCount: anomalyRes.rows[0].orphans,
    negativeDurationCount: anomalyRes.rows[0].neg_dur,
    excessiveRenderedCount: anomalyRes.rows[0].exc_dur,
  });

  const finalStatus = qa.passed ? 'success' : 'failed_quality';
  await dwPool.query(
    `UPDATE dw.etl_runs
     SET status = $2, finished_at = NOW(), rows_loaded = $3::jsonb, quality_checks = $4::jsonb
     WHERE run_id = $1`,
    [runId, finalStatus, JSON.stringify(rowsLoaded), JSON.stringify(qa.checks)],
  );

  console.log(`[etl] Warehouse ETL finished (${finalStatus}).`);
  console.log(
    JSON.stringify(
      {
        runId,
        mode: runMode,
        status: finalStatus,
        sourceTarget,
        warehouseTarget,
        reloadSince,
        rowsExtracted,
        rowsLoaded,
        qualityChecks: qa.checks,
      },
      null,
      2,
    ),
  );

  if (!qa.passed) {
    process.exitCode = 1;
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (runId) {
    await dwPool
      .query(
        `UPDATE dw.etl_runs SET status = 'failed', finished_at = NOW(), error = $2 WHERE run_id = $1`,
        [runId, msg],
      )
      .catch(() => undefined);
  }
  console.error('[etl] Warehouse ETL failed:', msg);
  process.exitCode = 1;
} finally {
  await dwPool.end();
}
