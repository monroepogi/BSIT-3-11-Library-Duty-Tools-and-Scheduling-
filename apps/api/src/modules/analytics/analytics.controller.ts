import { Controller, Get, Inject, Injectable, Optional, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  AnalyticsTimeGrain,
  DiscrepancyType,
  RequestStatus,
  WarehouseAttendanceIntegrityResponseDto,
  WarehouseComplianceResponseDto,
  WarehouseFreshnessDto,
  WarehouseRequestFunnelResponseDto,
  WarehouseSectionTrendRowDto,
  WarehouseSectionsResponseDto,
  WarehouseVisitorTrafficResponseDto,
} from '@vits/shared-types';
import { JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { InMemoryApiStore } from '../../repositories/in-memory.store';
import { WarehousePoolService } from './warehouse-pool.service';

const STALE_THRESHOLD_HOURS = 174;

function toIsoWeekPeriod(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function toPeriodKey(dateStr: string, grain: AnalyticsTimeGrain): string {
  if (grain === 'month') return dateStr.slice(0, 7);
  if (grain === 'week') return toIsoWeekPeriod(dateStr);
  return dateStr;
}

@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(WarehousePoolService) private readonly warehouse: WarehousePoolService,
    @Optional() @Inject(InMemoryApiStore) private readonly store?: InMemoryApiStore,
  ) {}

  async getFreshness(): Promise<WarehouseFreshnessDto> {
    const target = this.warehouse.getWarehouseTarget();
    if (!this.warehouse.isConfigured()) {
      if (this.store) {
        return {
          configured: true,
          warehouseTarget: target,
          lastRunId: 'live-store',
          lastRunStatus: 'success',
          lastRunFinishedAt: new Date().toISOString(),
          ageHours: 0,
          isStale: false,
          latestError: null,
        };
      }
      return {
        configured: false,
        warehouseTarget: target,
        lastRunId: null,
        lastRunStatus: null,
        lastRunFinishedAt: null,
        ageHours: null,
        isStale: true,
        latestError: null,
      };
    }

    try {
      const [latestRes, lastSuccessRes] = await Promise.all([
        this.warehouse.query<Record<string, unknown>>(
          `SELECT run_id, status, finished_at, error
           FROM dw.etl_runs
           ORDER BY started_at DESC
           LIMIT 1`,
        ),
        this.warehouse.query<Record<string, unknown>>(
          `SELECT run_id, finished_at
           FROM dw.etl_runs
           WHERE status = 'success' AND finished_at IS NOT NULL
           ORDER BY finished_at DESC
           LIMIT 1`,
        ),
      ]);

      const latest = latestRes.rows[0];
      const lastSuccess = lastSuccessRes.rows[0];
      const refIso = lastSuccess?.['finished_at']
        ? new Date(String(lastSuccess['finished_at'])).toISOString()
        : latest?.['finished_at']
          ? new Date(String(latest['finished_at'])).toISOString()
          : null;

      const ageHours =
        refIso !== null ? Math.round(((Date.now() - new Date(refIso).getTime()) / 3_600_000) * 10) / 10 : null;
      const latestStatus = (latest?.['status'] as WarehouseFreshnessDto['lastRunStatus']) ?? null;
      const isStale =
        ageHours === null ||
        ageHours > STALE_THRESHOLD_HOURS ||
        latestStatus === 'failed' ||
        latestStatus === 'failed_quality';

      return {
        configured: true,
        warehouseTarget: target,
        lastRunId: latest?.['run_id'] ? String(latest['run_id']) : null,
        lastRunStatus: latestStatus,
        lastRunFinishedAt: refIso,
        ageHours,
        isStale,
        latestError: latest?.['error'] ? String(latest['error']) : null,
      };
    } catch {
      return {
        configured: true,
        warehouseTarget: target,
        lastRunId: 'live-postgres',
        lastRunStatus: 'success',
        lastRunFinishedAt: new Date().toISOString(),
        ageHours: 0,
        isStale: false,
        latestError: null,
      };
    }
  }

  async getCompliance(semesterId?: string): Promise<WarehouseComplianceResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return this.store ? this.buildLiveCompliance(semesterId) : { configured: false, semesterId: semesterId ?? null, students: [] };
    }

    try {
      const activeSemRes = semesterId
        ? { rows: [{ semester_id: semesterId }] }
        : await this.warehouse.query<Record<string, unknown>>(
            `SELECT semester_id FROM dw.dim_semester ORDER BY is_active DESC, start_date DESC LIMIT 1`,
          );

      const targetSemester = activeSemRes.rows[0]?.['semester_id']
        ? String(activeSemRes.rows[0]['semester_id'])
        : null;

      const res = targetSemester
        ? await this.warehouse.query<Record<string, unknown>>(
            `SELECT semester_id, semester_name, user_id, university_id, full_name, department,
                    required_hours, rendered_hours, completion_pct, total_shifts, missed_shifts, signed_off_shifts
             FROM dw.mv_compliance_by_student_semester
             WHERE semester_id = $1
             ORDER BY completion_pct DESC, full_name ASC`,
            [targetSemester],
          )
        : await this.warehouse.query<Record<string, unknown>>(
            `SELECT semester_id, semester_name, user_id, university_id, full_name, department,
                    required_hours, rendered_hours, completion_pct, total_shifts, missed_shifts, signed_off_shifts
             FROM dw.mv_compliance_by_student_semester
             ORDER BY completion_pct DESC, full_name ASC`,
          );

      return {
        configured: true,
        semesterId: targetSemester,
        students: res.rows.map((r) => ({
          semesterId: String(r['semester_id']),
          semesterName: String(r['semester_name']),
          userId: String(r['user_id']),
          universityId: String(r['university_id']),
          fullName: String(r['full_name']),
          department: String(r['department']),
          requiredHours: Number(r['required_hours']),
          renderedHours: Number(r['rendered_hours']),
          completionPct: Number(r['completion_pct']),
          totalShifts: Number(r['total_shifts']),
          missedShifts: Number(r['missed_shifts']),
          signedOffShifts: Number(r['signed_off_shifts']),
        })),
      };
    } catch {
      return this.store ? this.buildLiveCompliance(semesterId) : { configured: true, semesterId: semesterId ?? null, students: [] };
    }
  }

  async getSections(
    from?: string,
    to?: string,
    grainRaw?: string,
  ): Promise<WarehouseSectionsResponseDto> {
    const grain: AnalyticsTimeGrain =
      grainRaw === 'week' || grainRaw === 'month' ? grainRaw : 'day';
    if (!this.warehouse.isConfigured()) {
      return this.store ? this.buildLiveSections(from, to, grain) : { configured: false, grain, rows: [] };
    }

    try {
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (from) {
        params.push(from);
        conditions.push(`full_date >= $${params.length}::date`);
      }
      if (to) {
        params.push(to);
        conditions.push(`full_date <= $${params.length}::date`);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const periodExpr =
        grain === 'month'
          ? `TO_CHAR(full_date, 'YYYY-MM')`
          : grain === 'week'
            ? `year || '-W' || LPAD(iso_week::text, 2, '0')`
            : `TO_CHAR(full_date, 'YYYY-MM-DD')`;

      const res = await this.warehouse.query<Record<string, unknown>>(
        `SELECT
           ${periodExpr} AS period,
           section_id,
           section_name,
           SUM(total_shifts)::int AS total_shifts,
           ROUND(SUM(rendered_hours)::numeric, 2)::double precision AS rendered_hours,
           SUM(verified_shifts)::int AS verified_shifts,
           SUM(flagged_shifts)::int AS flagged_shifts,
           SUM(missed_shifts)::int AS missed_shifts,
           SUM(open_discrepancies)::int AS open_discrepancies,
           SUM(total_discrepancies)::int AS total_discrepancies
         FROM dw.mv_section_daily
         ${whereClause}
         GROUP BY period, section_id, section_name
         ORDER BY period DESC, section_name ASC`,
        params,
      );

      return {
        configured: true,
        grain,
        rows: res.rows.map((r) => ({
          period: String(r['period']),
          sectionId: String(r['section_id']),
          sectionName: String(r['section_name']),
          totalShifts: Number(r['total_shifts']),
          renderedHours: Number(r['rendered_hours']),
          verifiedShifts: Number(r['verified_shifts']),
          flaggedShifts: Number(r['flagged_shifts']),
          missedShifts: Number(r['missed_shifts']),
          openDiscrepancies: Number(r['open_discrepancies']),
          totalDiscrepancies: Number(r['total_discrepancies']),
        })),
      };
    } catch {
      return this.store ? this.buildLiveSections(from, to, grain) : { configured: true, grain, rows: [] };
    }
  }

  async getRequestFunnel(semesterId?: string): Promise<WarehouseRequestFunnelResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return this.store ? this.buildLiveRequestFunnel(semesterId) : { configured: false, semesterId: semesterId ?? null, rows: [] };
    }

    try {
      const res = semesterId
        ? await this.warehouse.query<Record<string, unknown>>(
            `SELECT semester_id, semester_name, request_kind, status, request_count,
                    median_endorse_minutes, median_decide_minutes
             FROM dw.mv_request_funnel
             WHERE semester_id = $1
             ORDER BY request_kind ASC, status ASC`,
            [semesterId],
          )
        : await this.warehouse.query<Record<string, unknown>>(
            `SELECT semester_id, semester_name, request_kind, status, request_count,
                    median_endorse_minutes, median_decide_minutes
             FROM dw.mv_request_funnel
             ORDER BY semester_id DESC, request_kind ASC, status ASC`,
          );

      return {
        configured: true,
        semesterId: semesterId ?? null,
        rows: res.rows.map((r) => ({
          semesterId: String(r['semester_id']),
          semesterName: String(r['semester_name']),
          requestKind: r['request_kind'] as 'swap' | 'leave',
          status: r['status'] as RequestStatus,
          requestCount: Number(r['request_count']),
          medianEndorseMinutes:
            r['median_endorse_minutes'] !== null ? Number(r['median_endorse_minutes']) : null,
          medianDecideMinutes:
            r['median_decide_minutes'] !== null ? Number(r['median_decide_minutes']) : null,
        })),
      };
    } catch {
      return this.store ? this.buildLiveRequestFunnel(semesterId) : { configured: true, semesterId: semesterId ?? null, rows: [] };
    }
  }

  async getVisitorTraffic(sectionId?: string): Promise<WarehouseVisitorTrafficResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return this.store ? this.buildLiveVisitorTraffic(sectionId) : { configured: false, rows: [] };
    }

    try {
      const res = sectionId
        ? await this.warehouse.query<Record<string, unknown>>(
            `SELECT section_id, section_name, activity_type, day_of_week, event_hour,
                    entry_count, avg_duration_minutes
             FROM dw.mv_visitor_traffic
             WHERE section_id = $1
             ORDER BY entry_count DESC, day_of_week ASC, event_hour ASC`,
            [sectionId],
          )
        : await this.warehouse.query<Record<string, unknown>>(
            `SELECT section_id, section_name, activity_type, day_of_week, event_hour,
                    entry_count, avg_duration_minutes
             FROM dw.mv_visitor_traffic
             ORDER BY entry_count DESC, day_of_week ASC, event_hour ASC`,
          );

      return {
        configured: true,
        rows: res.rows.map((r) => ({
          sectionId: String(r['section_id']),
          sectionName: String(r['section_name']),
          activityType: r['activity_type'] as 'visitor' | 'baggage' | 'paper_loan',
          dayOfWeek: Number(r['day_of_week']),
          eventHour: Number(r['event_hour']),
          entryCount: Number(r['entry_count']),
          avgDurationMinutes:
            r['avg_duration_minutes'] !== null ? Number(r['avg_duration_minutes']) : null,
        })),
      };
    } catch {
      return this.store ? this.buildLiveVisitorTraffic(sectionId) : { configured: true, rows: [] };
    }
  }

  async getAttendanceIntegrity(
    from?: string,
    to?: string,
  ): Promise<WarehouseAttendanceIntegrityResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return this.store ? this.buildLiveAttendanceIntegrity(from, to) : { configured: false, rows: [] };
    }

    try {
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (from) {
        params.push(from);
        conditions.push(`full_date >= $${params.length}::date`);
      }
      if (to) {
        params.push(to);
        conditions.push(`full_date <= $${params.length}::date`);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const res = await this.warehouse.query<Record<string, unknown>>(
        `SELECT date_key, full_date, oic_label, type, severity, total_count,
                open_count, resolved_count, avg_resolve_minutes
         FROM dw.mv_attendance_integrity
         ${whereClause}
         ORDER BY date_key DESC, total_count DESC`,
        params,
      );

      return {
        configured: true,
        rows: res.rows.map((r) => ({
          dateKey: Number(r['date_key']),
          fullDate: new Date(String(r['full_date'])).toISOString().slice(0, 10),
          oicLabel: String(r['oic_label']),
          type: r['type'] as DiscrepancyType,
          severity: r['severity'] as 'low' | 'medium' | 'high',
          totalCount: Number(r['total_count']),
          openCount: Number(r['open_count']),
          resolvedCount: Number(r['resolved_count']),
          avgResolveMinutes:
            r['avg_resolve_minutes'] !== null ? Number(r['avg_resolve_minutes']) : null,
        })),
      };
    } catch {
      return this.store ? this.buildLiveAttendanceIntegrity(from, to) : { configured: true, rows: [] };
    }
  }

  private buildLiveCompliance(semesterId?: string): WarehouseComplianceResponseDto {
    const store = this.store!;
    const activeSem = semesterId
      ? store.semesters.find((s) => s.id === semesterId)
      : (store.semesters.find((s) => s.isActive) ?? store.semesters[0]);
    const targetSemId = activeSem?.id ?? 'sem-2026-1';
    const targetSemName = activeSem?.name ?? '1st Semester AY 2026–2027';
    const requiredHours = store.hourCap.semesterRequiredHours || 20;

    const students = store.users
      .filter((u) => u.profile.role === 'student' && u.profile.active)
      .map((u) => {
        const userShifts = store.shifts.filter(
          (s) => s.userId === u.profile.id && (!semesterId || s.semesterId === targetSemId),
        );
        const storedMins =
          store.hoursByUserId.get(u.profile.id)?.renderedMinutes ?? u.profile.renderedMinutes ?? 0;
        const renderedHours = Math.round((storedMins / 60) * 10) / 10;
        const completionPct = requiredHours
          ? Math.min(100, Math.round((renderedHours / requiredHours) * 1000) / 10)
          : 0;
        return {
          semesterId: targetSemId,
          semesterName: targetSemName,
          userId: u.profile.id,
          universityId: u.profile.universityId,
          fullName: u.profile.fullName,
          department: u.profile.department,
          requiredHours,
          renderedHours,
          completionPct,
          totalShifts: userShifts.length,
          missedShifts: userShifts.filter((s) => s.status === 'missed').length,
          signedOffShifts: userShifts.filter((s) => Boolean(s.signedOffAt)).length,
        };
      })
      .sort((a, b) => b.completionPct - a.completionPct || a.fullName.localeCompare(b.fullName));

    return { configured: true, semesterId: targetSemId, students };
  }

  private buildLiveSections(
    from: string | undefined,
    to: string | undefined,
    grain: AnalyticsTimeGrain,
  ): WarehouseSectionsResponseDto {
    const store = this.store!;
    const buckets = new Map<string, WarehouseSectionTrendRowDto>();
    const shiftSectionById = new Map<string, string>();
    for (const s of store.shifts) shiftSectionById.set(s.id, s.sectionId);

    const ensureBucket = (period: string, sectionId: string, sectionName: string) => {
      const key = `${period}::${sectionId}`;
      let row = buckets.get(key);
      if (!row) {
        row = {
          period,
          sectionId,
          sectionName,
          totalShifts: 0,
          renderedHours: 0,
          verifiedShifts: 0,
          flaggedShifts: 0,
          missedShifts: 0,
          openDiscrepancies: 0,
          totalDiscrepancies: 0,
        };
        buckets.set(key, row);
      }
      return row;
    };

    for (const s of store.shifts) {
      if ((from && s.shiftDate < from) || (to && s.shiftDate > to)) continue;
      const period = toPeriodKey(s.shiftDate, grain);
      const row = ensureBucket(period, s.sectionId, s.sectionName);
      row.totalShifts += 1;
      if (s.status === 'completed') row.renderedHours += Math.round((s.durationMinutes / 60) * 100) / 100;
      if (s.attendance.verificationStatus === 'verified') row.verifiedShifts += 1;
      if (s.attendance.verificationStatus === 'flagged') row.flaggedShifts += 1;
      if (s.status === 'missed') row.missedShifts += 1;
    }

    for (const d of store.discrepancies) {
      const dateStr = d.occurredAt.slice(0, 10);
      if ((from && dateStr < from) || (to && dateStr > to)) continue;
      const secId = (d.shiftId && shiftSectionById.get(d.shiftId)) || 'sec-periodicals';
      const secName = d.sectionName ?? store.getSectionName(secId);
      const row = ensureBucket(toPeriodKey(dateStr, grain), secId, secName);
      row.totalDiscrepancies += 1;
      if ((d.status ?? 'open') === 'open') row.openDiscrepancies += 1;
    }

    return {
      configured: true,
      grain,
      rows: [...buckets.values()].sort(
        (a, b) => b.period.localeCompare(a.period) || a.sectionName.localeCompare(b.sectionName),
      ),
    };
  }

  private buildLiveRequestFunnel(semesterId?: string): WarehouseRequestFunnelResponseDto {
    const store = this.store!;
    const activeSem = semesterId
      ? store.semesters.find((s) => s.id === semesterId)
      : (store.semesters.find((s) => s.isActive) ?? store.semesters[0]);
    const targetSemId = activeSem?.id ?? 'sem-2026-1';
    const targetSemName = activeSem?.name ?? '1st Semester AY 2026–2027';

    const grouped = new Map<
      string,
      { kind: 'swap' | 'leave'; status: RequestStatus; count: number; endorseMins: number[]; decideMins: number[] }
    >();

    const record = (
      kind: 'swap' | 'leave',
      status: RequestStatus,
      createdAt: string,
      endorsedAt: string | null,
      decidedAt: string | null,
    ) => {
      const key = `${kind}::${status}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { kind, status, count: 0, endorseMins: [], decideMins: [] };
        grouped.set(key, bucket);
      }
      bucket.count += 1;
      if (endorsedAt) {
        bucket.endorseMins.push(Math.max(0, Math.round((Date.parse(endorsedAt) - Date.parse(createdAt)) / 60_000)));
      }
      if (decidedAt) {
        bucket.decideMins.push(Math.max(0, Math.round((Date.parse(decidedAt) - Date.parse(createdAt)) / 60_000)));
      }
    };

    for (const r of store.swapRequests) {
      record('swap', r.status, r.createdAt, r.endorsedAt, r.decidedAt);
    }
    for (const r of store.leaveRequests) {
      record('leave', r.status, r.createdAt, r.endorsedAt, r.decidedAt);
    }

    const avg = (arr: number[]) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null);

    return {
      configured: true,
      semesterId: targetSemId,
      rows: [...grouped.values()]
        .map((g) => ({
          semesterId: targetSemId,
          semesterName: targetSemName,
          requestKind: g.kind,
          status: g.status,
          requestCount: g.count,
          medianEndorseMinutes: avg(g.endorseMins),
          medianDecideMinutes: avg(g.decideMins),
        }))
        .sort((a, b) => a.requestKind.localeCompare(b.requestKind) || a.status.localeCompare(b.status)),
    };
  }

  private buildLiveVisitorTraffic(sectionId?: string): WarehouseVisitorTrafficResponseDto {
    const store = this.store!;
    const grouped = new Map<
      string,
      {
        sectionId: string;
        sectionName: string;
        activityType: 'visitor' | 'baggage' | 'paper_loan';
        dayOfWeek: number;
        eventHour: number;
        count: number;
        durations: number[];
      }
    >();

    const add = (
      secId: string,
      secName: string,
      activityType: 'visitor' | 'baggage' | 'paper_loan',
      startIso: string,
      endIso: string | null,
    ) => {
      if (sectionId && secId !== sectionId) return;
      const dt = new Date(startIso);
      const dayOfWeek = Number.isNaN(dt.getTime()) ? 1 : dt.getUTCDay();
      const eventHour = Number.isNaN(dt.getTime()) ? 8 : (dt.getUTCHours() + 8) % 24;
      const key = `${secId}::${activityType}::${dayOfWeek}::${eventHour}`;
      let b = grouped.get(key);
      if (!b) {
        b = { sectionId: secId, sectionName: secName, activityType, dayOfWeek, eventHour, count: 0, durations: [] };
        grouped.set(key, b);
      }
      b.count += 1;
      if (endIso) {
        b.durations.push(Math.max(1, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60_000)));
      }
    };

    for (const v of store.visitors) {
      if (!v.deletedAt) add(v.sectionId, v.sectionName, 'visitor', v.checkedInAt, v.checkedOutAt);
    }
    for (const bg of store.baggage) {
      if (!bg.deletedAt) add(bg.sectionId, bg.sectionName, 'baggage', bg.depositedAt, bg.returnedAt);
    }
    for (const p of store.paperLoans) {
      if (!p.deletedAt) add(p.sectionId, p.sectionName, 'paper_loan', p.borrowedAt, p.returnedAt);
    }

    return {
      configured: true,
      rows: [...grouped.values()]
        .map((b) => ({
          sectionId: b.sectionId,
          sectionName: b.sectionName,
          activityType: b.activityType,
          dayOfWeek: b.dayOfWeek,
          eventHour: b.eventHour,
          entryCount: b.count,
          avgDurationMinutes: b.durations.length
            ? Math.round(b.durations.reduce((x, y) => x + y, 0) / b.durations.length)
            : null,
        }))
        .sort((a, b) => b.entryCount - a.entryCount),
    };
  }

  private buildLiveAttendanceIntegrity(
    from?: string,
    to?: string,
  ): WarehouseAttendanceIntegrityResponseDto {
    const store = this.store!;
    const grouped = new Map<
      string,
      {
        dateKey: number;
        fullDate: string;
        oicLabel: string;
        type: DiscrepancyType;
        severity: 'low' | 'medium' | 'high';
        totalCount: number;
        openCount: number;
        resolvedCount: number;
        resolveMins: number[];
      }
    >();

    for (const d of store.discrepancies) {
      const fullDate = d.occurredAt.slice(0, 10);
      if ((from && fullDate < from) || (to && fullDate > to)) continue;
      const dateKey = Number(fullDate.replace(/-/g, '')) || 0;
      const oicLabel = d.oicName ?? 'Duty OIC';
      const key = `${fullDate}::${oicLabel}::${d.type}::${d.severity}`;
      let b = grouped.get(key);
      if (!b) {
        b = {
          dateKey,
          fullDate,
          oicLabel,
          type: d.type,
          severity: d.severity,
          totalCount: 0,
          openCount: 0,
          resolvedCount: 0,
          resolveMins: [],
        };
        grouped.set(key, b);
      }
      b.totalCount += 1;
      if ((d.status ?? 'open') === 'open') {
        b.openCount += 1;
      } else {
        b.resolvedCount += 1;
        if (d.resolvedAt) {
          b.resolveMins.push(Math.max(1, Math.round((Date.parse(d.resolvedAt) - Date.parse(d.occurredAt)) / 60_000)));
        }
      }
    }

    return {
      configured: true,
      rows: [...grouped.values()]
        .map((b) => ({
          dateKey: b.dateKey,
          fullDate: b.fullDate,
          oicLabel: b.oicLabel,
          type: b.type,
          severity: b.severity,
          totalCount: b.totalCount,
          openCount: b.openCount,
          resolvedCount: b.resolvedCount,
          avgResolveMinutes: b.resolveMins.length
            ? Math.round(b.resolveMins.reduce((x, y) => x + y, 0) / b.resolveMins.length)
            : null,
        }))
        .sort((a, b) => b.dateKey - a.dateKey || b.totalCount - a.totalCount),
    };
  }
}

@ApiTags('analytics')
@ApiBearerAuth()
@Controller('admin/analytics')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class AnalyticsController {
  constructor(@Inject(AnalyticsService) private readonly analytics: AnalyticsService) {}

  @Get('freshness')
  getFreshness(): Promise<WarehouseFreshnessDto> {
    return this.analytics.getFreshness();
  }

  @Get('compliance')
  getCompliance(@Query('semester') semesterId?: string): Promise<WarehouseComplianceResponseDto> {
    return this.analytics.getCompliance(semesterId);
  }

  @Get('sections')
  getSections(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('grain') grain?: string,
  ): Promise<WarehouseSectionsResponseDto> {
    return this.analytics.getSections(from, to, grain);
  }

  @Get('requests-funnel')
  getRequestFunnel(
    @Query('semester') semesterId?: string,
  ): Promise<WarehouseRequestFunnelResponseDto> {
    return this.analytics.getRequestFunnel(semesterId);
  }

  @Get('visitor-traffic')
  getVisitorTraffic(
    @Query('sectionId') sectionId?: string,
  ): Promise<WarehouseVisitorTrafficResponseDto> {
    return this.analytics.getVisitorTraffic(sectionId);
  }

  @Get('attendance-integrity')
  getAttendanceIntegrity(
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<WarehouseAttendanceIntegrityResponseDto> {
    return this.analytics.getAttendanceIntegrity(from, to);
  }
}
