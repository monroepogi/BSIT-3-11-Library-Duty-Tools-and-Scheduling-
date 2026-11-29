import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import { loadApiConfig, type ActiveDatabaseTarget, type ApiConfig } from '../../common/config';
import { createPgPoolOptions, type QueryExecutor } from '../../database/dual-supabase.service';

@Injectable()
export class WarehousePoolService implements QueryExecutor, OnModuleDestroy {
  private readonly cfg: ApiConfig;
  private pool: Pool | null = null;
  private customExecutor: QueryExecutor | null = null;

  constructor(@Optional() configOverride?: ApiConfig, @Optional() executorOverride?: QueryExecutor) {
    this.cfg =
      configOverride && 'jwtAccessSecret' in configOverride ? configOverride : loadApiConfig();

    if (executorOverride && typeof executorOverride.query === 'function') {
      this.customExecutor = executorOverride;
      return;
    }

    // Keep test runs isolated from external Supabase unless explicitly overridden
    if (process.env['NODE_ENV'] === 'test' && !configOverride) {
      return;
    }

    const url = this.resolveWarehouseUrl();
    if (url) {
      const isServerless = process.env['VERCEL'] === '1';
      this.pool = new Pool({ ...createPgPoolOptions(url), max: isServerless ? 2 : 5 });
    }
  }

  private resolveWarehouseUrl(): string {
    if (this.cfg.dwTarget === 'primary') {
      return this.cfg.databaseUrlPrimary || this.cfg.databaseUrlBackup;
    }
    return this.cfg.databaseUrlBackup || this.cfg.databaseUrlPrimary;
  }

  static createForTesting(cfg: ApiConfig, executor?: QueryExecutor): WarehousePoolService {
    return new WarehousePoolService(cfg, executor);
  }

  getWarehouseTarget(): ActiveDatabaseTarget {
    return this.cfg.dwTarget;
  }

  isConfigured(): boolean {
    return Boolean(this.customExecutor || this.pool);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    if (this.customExecutor) {
      return this.customExecutor.query<R>(sql, params);
    }
    if (!this.pool) {
      throw new Error('Warehouse pool is not configured.');
    }
    const res: QueryResult<R> = await this.pool.query<R>(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
