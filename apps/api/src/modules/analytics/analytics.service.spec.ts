import { describe, expect, it } from 'vitest';
import { loadApiConfig } from '../../common/config';
import type { QueryExecutor } from '../../database/dual-supabase.service';
import { InMemoryApiStore } from '../../repositories/in-memory.store';
import { AnalyticsService } from './analytics.controller';
import { WarehousePoolService } from './warehouse-pool.service';

describe('AnalyticsService OLAP Query Mappings (Phase 2)', () => {
  it('returns unconfigured empty state cleanly when warehouse pool is disabled', async () => {
    const pool = WarehousePoolService.createForTesting({
      ...loadApiConfig(),
      databaseUrlPrimary: '',
      databaseUrlBackup: '',
    });
    const svc = new AnalyticsService(pool);

    const freshness = await svc.getFreshness();
    expect(freshness.configured).toBe(false);
    expect(freshness.isStale).toBe(true);
    expect((await svc.getCompliance()).students).toEqual([]);
    expect((await svc.getSections()).rows).toEqual([]);
    expect((await svc.getRequestFunnel()).rows).toEqual([]);
    expect((await svc.getVisitorTraffic()).rows).toEqual([]);
    expect((await svc.getAttendanceIntegrity()).rows).toEqual([]);
    await pool.onModuleDestroy();
  });

  it('maps warehouse materialized view rows and computes freshness + weekly grain SQL', async () => {
    const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockExecutor: QueryExecutor = {
      async query(sql: string, params: unknown[] = []) {
        executedQueries.push({ sql, params });
        if (sql.includes('FROM dw.etl_runs') && sql.includes('LIMIT 1')) {
          return {
            rows: [
              {
                run_id: 'run-1',
                status: 'success',
                finished_at: new Date().toISOString(),
                error: null,
              },
            ] as never,
            rowCount: 1,
          };
        }
        if (sql.includes('FROM dw.mv_compliance_by_student_semester')) {
          return {
            rows: [
              {
                semester_id: 'sem-2026-1',
                semester_name: '1st Sem AY 2026–2027',
                user_id: 'usr-student-maria',
                university_id: '2024-10482',
                full_name: 'Maria Santos',
                department: 'BS LIS',
                required_hours: 90,
                rendered_hours: 4,
                completion_pct: 4.4,
                total_shifts: 3,
                missed_shifts: 0,
                signed_off_shifts: 1,
              },
            ] as never,
            rowCount: 1,
          };
        }
        if (sql.includes('FROM dw.mv_section_daily')) {
          return {
            rows: [
              {
                period: '2026-W48',
                section_id: 'sec-periodicals',
                section_name: 'Periodicals & Serials',
                total_shifts: 4,
                rendered_hours: 4,
                verified_shifts: 1,
                flagged_shifts: 0,
                missed_shifts: 0,
                open_discrepancies: 0,
                total_discrepancies: 0,
              },
            ] as never,
            rowCount: 1,
          };
        }
        return { rows: [] as never, rowCount: 0 };
      },
    };

    const pool = WarehousePoolService.createForTesting(
      { ...loadApiConfig(), dwTarget: 'backup' },
      mockExecutor,
    );
    const svc = new AnalyticsService(pool);

    const freshness = await svc.getFreshness();
    expect(freshness.configured).toBe(true);
    expect(freshness.warehouseTarget).toBe('backup');
    expect(freshness.lastRunStatus).toBe('success');
    expect(freshness.isStale).toBe(false);

    const comp = await svc.getCompliance('sem-2026-1');
    expect(comp.students).toHaveLength(1);
    expect(comp.students[0].renderedHours).toBe(4);

    const sec = await svc.getSections('2026-11-01', '2026-11-30', 'week');
    expect(sec.grain).toBe('week');
    expect(sec.rows[0].period).toBe('2026-W48');
    expect(executedQueries.some((q) => q.sql.includes("'-W'"))).toBe(true);

    await pool.onModuleDestroy();
  });

  it('falls back gracefully to InMemoryApiStore when dw schema tables are absent', async () => {
    const failingExecutor: QueryExecutor = {
      async query() {
        throw new Error('relation "dw.etl_runs" does not exist');
      },
    };
    const pool = WarehousePoolService.createForTesting(loadApiConfig(), failingExecutor);
    const store = new InMemoryApiStore();
    const svc = new AnalyticsService(pool, store);

    const freshness = await svc.getFreshness();
    expect(freshness.configured).toBe(true);
    expect(freshness.lastRunStatus).toBe('success');

    const comp = await svc.getCompliance();
    expect(comp.configured).toBe(true);
    expect(comp.students.length).toBeGreaterThanOrEqual(2);
    expect((await svc.getSections(undefined, undefined, 'day')).configured).toBe(true);
    expect((await svc.getRequestFunnel()).configured).toBe(true);
    expect((await svc.getVisitorTraffic()).configured).toBe(true);
    expect((await svc.getAttendanceIntegrity()).configured).toBe(true);

    await pool.onModuleDestroy();
  });
});
