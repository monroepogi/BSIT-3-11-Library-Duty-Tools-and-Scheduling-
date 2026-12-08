export interface LibraryDateParts {
  dateKey: number;
  isoDate: string;
  year: number;
  quarter: number;
  month: number;
  monthName: string;
  dayOfWeek: number;
  dayName: string;
  isWeekend: boolean;
  hour: number;
}

export function toLibraryDateParts(input: string | Date, timeZone?: string): LibraryDateParts;

export interface Scd2UserRecord {
  user_key?: number;
  user_id: string;
  university_id: string;
  full_name: string;
  role: string;
  department: string;
  active: boolean;
}

export function diffUserScd2(
  existing: Scd2UserRecord | null,
  incoming: Scd2UserRecord,
): { action: 'insert' | 'noop' | 'update_scd2' };

export function computeShiftMeasures(row: {
  duration_minutes: number;
  starts_at: string;
  check_in_at: string | null;
  check_out_at: string | null;
  status: string;
  signed_off_at: string | null;
}): {
  scheduledMinutes: number;
  renderedMinutes: number;
  lateMinutes: number;
  isMissed: boolean;
  isSignedOff: boolean;
};

export function computeAttendanceMeasures(row: {
  oic_ts: string;
  server_received_at: string;
}): {
  syncLatencyMs: number;
  clockDriftMs: number;
};

export function computeDurationMinutes(startIso: string, endIso: string): number | null;

export interface QualityCheckItem {
  name: string;
  passed: boolean;
  details?: string;
}

export function evaluateQualityChecks(metrics: {
  sourceShiftCount: number;
  dwShiftCount: number;
  orphanFactCount: number;
  negativeDurationCount: number;
  excessiveRenderedCount: number;
}): {
  passed: boolean;
  checks: QualityCheckItem[];
};
