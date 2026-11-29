import { describe, expect, it } from 'vitest';
import {
  computeAttendanceMeasures,
  computeDurationMinutes,
  computeShiftMeasures,
  diffUserScd2,
  evaluateQualityChecks,
  toLibraryDateParts,
} from '../../../../../tools/etl/transforms.mjs';

describe('ETL Transforms & Quality Checks (Phase 1)', () => {
  it('converts timestamps to Asia/Manila calendar dimension parts accurately', () => {
    // 2026-11-29T17:30:00Z is 2026-11-30T01:30:00+08:00 in Asia/Manila (Monday)
    const parts = toLibraryDateParts('2026-11-29T17:30:00.000Z', 'Asia/Manila');
    expect(parts.dateKey).toBe(20261130);
    expect(parts.isoDate).toBe('2026-11-30');
    expect(parts.year).toBe(2026);
    expect(parts.quarter).toBe(4);
    expect(parts.month).toBe(11);
    expect(parts.monthName).toBe('Nov');
    expect(parts.dayOfWeek).toBe(1);
    expect(parts.dayName).toBe('Mon');
    expect(parts.isWeekend).toBe(false);
    expect(parts.hour).toBe(1);

    const dateOnly = toLibraryDateParts('2026-11-29', 'Asia/Manila');
    expect(dateOnly.dateKey).toBe(20261129);
    expect(dateOnly.isWeekend).toBe(true);
  });

  it('detects Type 2 SCD transitions without inspecting PII', () => {
    const existing = {
      user_key: 10,
      user_id: 'usr-1',
      university_id: '2024-0001',
      full_name: 'Maria Santos',
      role: 'student',
      department: 'BS LIS',
      active: true,
    };

    expect(diffUserScd2(null, existing)).toEqual({ action: 'insert' });
    expect(diffUserScd2(existing, { ...existing })).toEqual({ action: 'noop' });
    expect(diffUserScd2(existing, { ...existing, role: 'oic' })).toEqual({ action: 'update_scd2' });
    expect(diffUserScd2(existing, { ...existing, active: false })).toEqual({ action: 'update_scd2' });
  });

  it('derives shift rendered minutes, late minutes, missed and sign-off flags', () => {
    const onTime = computeShiftMeasures({
      duration_minutes: 240,
      starts_at: '2026-11-29T08:00:00+08:00',
      check_in_at: '2026-11-29T08:12:00+08:00',
      check_out_at: '2026-11-29T12:12:00+08:00',
      status: 'completed',
      signed_off_at: '2026-11-29T12:15:00+08:00',
    });
    expect(onTime).toEqual({
      scheduledMinutes: 240,
      renderedMinutes: 240,
      lateMinutes: 12,
      isMissed: false,
      isSignedOff: true,
    });

    const missed = computeShiftMeasures({
      duration_minutes: 180,
      starts_at: '2026-11-29T08:00:00+08:00',
      check_in_at: null,
      check_out_at: null,
      status: 'missed',
      signed_off_at: null,
    });
    expect(missed).toEqual({
      scheduledMinutes: 180,
      renderedMinutes: 0,
      lateMinutes: 0,
      isMissed: true,
      isSignedOff: false,
    });
  });

  it('computes scan sync latency, clock drift, and durations cleanly', () => {
    expect(
      computeAttendanceMeasures({
        oic_ts: '2026-11-29T08:00:00.000Z',
        server_received_at: '2026-11-29T08:00:05.500Z',
      }),
    ).toEqual({ syncLatencyMs: 5500, clockDriftMs: 5500 });

    expect(computeDurationMinutes('2026-11-29T08:00:00Z', '2026-11-29T08:45:00Z')).toBe(45);
    expect(computeDurationMinutes('2026-11-29T09:00:00Z', '2026-11-29T08:00:00Z')).toBeNull();
  });

  it('evaluates post-load warehouse data quality checks', () => {
    const pass = evaluateQualityChecks({
      sourceShiftCount: 4,
      dwShiftCount: 4,
      orphanFactCount: 0,
      negativeDurationCount: 0,
      excessiveRenderedCount: 0,
    });
    expect(pass.passed).toBe(true);
    expect(pass.checks.every((c) => c.passed)).toBe(true);

    const fail = evaluateQualityChecks({
      sourceShiftCount: 4,
      dwShiftCount: 3,
      orphanFactCount: 1,
      negativeDurationCount: 0,
      excessiveRenderedCount: 1,
    });
    expect(fail.passed).toBe(false);
    expect(fail.checks.filter((c) => !c.passed)).toHaveLength(3);
  });
});
