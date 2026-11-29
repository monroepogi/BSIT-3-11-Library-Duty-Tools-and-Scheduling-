/**
 * Pure ETL Transform & Quality Validation Helpers for VITS Data Warehouse (Phase 1).
 * Kept free of database or network side effects for deterministic unit testing.
 */

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_TO_DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function computeIsoWeek(year, month, day) {
  const utc = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc - yearStart) / 86_400_000 + 1) / 7);
}

/**
 * Converts a Date or ISO/date string into Asia/Manila (or specified timezone)
 * calendar dimension attributes.
 */
export function toLibraryDateParts(value, timeZone = 'Asia/Manila') {
  const isDateOnly = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
  const dateObj = isDateOnly
    ? new Date(`${value.trim()}T00:00:00+08:00`)
    : value instanceof Date
      ? value
      : new Date(value);

  if (Number.isNaN(dateObj.getTime())) {
    throw new Error(`Invalid date value for ETL transform: ${String(value)}`);
  }

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  });

  const parts = {};
  for (const p of fmt.formatToParts(dateObj)) {
    parts[p.type] = p.value;
  }

  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const weekdayShort = String(parts.weekday).slice(0, 3);
  const dayOfWeek = SHORT_TO_DOW[weekdayShort] ?? dateObj.getUTCDay();
  const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const dateKey = year * 10000 + month * 100 + day;

  return {
    dateKey,
    isoDate,
    year,
    quarter: Math.floor((month - 1) / 3) + 1,
    month,
    monthName: MONTH_NAMES[month - 1],
    isoWeek: computeIsoWeek(year, month, day),
    dayOfWeek,
    dayName: DAY_NAMES[dayOfWeek],
    isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
    hour,
  };
}

/**
 * Computes Type 2 SCD transition decision for dim_user without inspecting PII.
 */
export function diffUserScd2(existingCurrent, sourceUser) {
  if (!existingCurrent) {
    return { action: 'insert' };
  }
  const changed =
    existingCurrent.university_id !== sourceUser.university_id ||
    existingCurrent.full_name !== sourceUser.full_name ||
    existingCurrent.role !== sourceUser.role ||
    existingCurrent.department !== sourceUser.department ||
    Boolean(existingCurrent.active) !== Boolean(sourceUser.active);

  return { action: changed ? 'update_scd2' : 'noop' };
}

/**
 * Returns non-negative integer duration in minutes between two timestamps,
 * or null if either bound is absent or invalid.
 */
export function computeDurationMinutes(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const startMs = new Date(startIso).getTime();
  const endMs = new Date(endIso).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return null;
  }
  return Math.round((endMs - startMs) / 60_000);
}

/**
 * Derives shift warehouse measures (rendered minutes, late minutes, missed/signed-off flags).
 */
export function computeShiftMeasures(shift) {
  const scheduledMinutes = Math.max(0, Number(shift.duration_minutes ?? 0) || 0);
  let renderedMinutes = 0;

  if (shift.check_in_at && shift.check_out_at) {
    const rawDiff = computeDurationMinutes(shift.check_in_at, shift.check_out_at);
    if (rawDiff !== null) {
      renderedMinutes = Math.min(rawDiff, scheduledMinutes + 120);
    }
  } else if (shift.status === 'completed') {
    renderedMinutes = scheduledMinutes;
  }

  let lateMinutes = 0;
  if (shift.check_in_at && shift.starts_at) {
    const startMs = new Date(shift.starts_at).getTime();
    const checkInMs = new Date(shift.check_in_at).getTime();
    if (!Number.isNaN(startMs) && !Number.isNaN(checkInMs) && checkInMs > startMs) {
      lateMinutes = Math.round((checkInMs - startMs) / 60_000);
    }
  }

  return {
    scheduledMinutes,
    renderedMinutes,
    lateMinutes,
    isMissed: shift.status === 'missed',
    isSignedOff: Boolean(shift.signed_off_at),
  };
}

/**
 * Derives QR attendance sync latency and absolute clock drift in milliseconds.
 */
export function computeAttendanceMeasures(scan) {
  const oicMs = new Date(scan.oic_ts).getTime();
  const serverMs = new Date(scan.server_received_at).getTime();
  if (Number.isNaN(oicMs) || Number.isNaN(serverMs)) {
    return { syncLatencyMs: 0, clockDriftMs: 0 };
  }
  const diff = serverMs - oicMs;
  return {
    syncLatencyMs: Math.round(diff),
    clockDriftMs: Math.round(Math.abs(diff)),
  };
}

/**
 * Evaluates post-load warehouse data quality assertions.
 */
export function evaluateQualityChecks(summary) {
  const checks = [
    {
      name: 'shift_row_parity',
      passed: Number(summary.sourceShiftCount) === Number(summary.dwShiftCount),
      details: `source=${summary.sourceShiftCount}, dw=${summary.dwShiftCount}`,
    },
    {
      name: 'zero_orphan_facts',
      passed: Number(summary.orphanFactCount ?? 0) === 0,
      details: `orphans=${summary.orphanFactCount ?? 0}`,
    },
    {
      name: 'valid_shift_durations',
      passed:
        Number(summary.negativeDurationCount ?? 0) === 0 &&
        Number(summary.excessiveRenderedCount ?? 0) === 0,
      details: `negative=${summary.negativeDurationCount ?? 0}, excessive=${summary.excessiveRenderedCount ?? 0}`,
    },
  ];

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}
