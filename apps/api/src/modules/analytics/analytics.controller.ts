import { Controller, Get, Inject, Injectable, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  AnalyticsTimeGrain,
  DiscrepancyType,
  RequestStatus,
  WarehouseAttendanceIntegrityResponseDto,
  WarehouseComplianceResponseDto,
  WarehouseFreshnessDto,
  WarehouseRequestFunnelResponseDto,
  WarehouseSectionsResponseDto,
  WarehouseVisitorTrafficResponseDto,
} from '@vits/shared-types';
import { JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { WarehousePoolService } from './warehouse-pool.service';

const STALE_THRESHOLD_HOURS = 174;

@Injectable()
export class AnalyticsService {
  constructor(@Inject(WarehousePoolService) private readonly warehouse: WarehousePoolService) {}

  async getFreshness(): Promise<WarehouseFreshnessDto> {
    const target = this.warehouse.getWarehouseTarget();
    if (!this.warehouse.isConfigured()) {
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
  }

  async getCompliance(semesterId?: string): Promise<WarehouseComplianceResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return { configured: false, semesterId: semesterId ?? null, students: [] };
    }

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
  }

  async getSections(
    from?: string,
    to?: string,
    grainRaw?: string,
  ): Promise<WarehouseSectionsResponseDto> {
    const grain: AnalyticsTimeGrain =
      grainRaw === 'week' || grainRaw === 'month' ? grainRaw : 'day';
    if (!this.warehouse.isConfigured()) {
      return { configured: false, grain, rows: [] };
    }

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
  }

  async getRequestFunnel(semesterId?: string): Promise<WarehouseRequestFunnelResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return { configured: false, semesterId: semesterId ?? null, rows: [] };
    }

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
  }

  async getVisitorTraffic(sectionId?: string): Promise<WarehouseVisitorTrafficResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return { configured: false, rows: [] };
    }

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
  }

  async getAttendanceIntegrity(
    from?: string,
    to?: string,
  ): Promise<WarehouseAttendanceIntegrityResponseDto> {
    if (!this.warehouse.isConfigured()) {
      return { configured: false, rows: [] };
    }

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
