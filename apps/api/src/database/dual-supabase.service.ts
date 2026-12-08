import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool, type QueryResult, type QueryResultRow } from 'pg';
import { loadApiConfig, type ActiveDatabaseTarget, type ApiConfig } from '../common/config';

export interface QueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number }>;
}

export interface DatabaseTargetStatus {
  configured: boolean;
  reachable: boolean;
  latencyMs: number | null;
  error?: string;
}

export interface DualDatabaseHealth {
  mode: 'postgres' | 'in-memory';
  activeDb: ActiveDatabaseTarget;
  autoFailover: boolean;
  primarySimulatedDown?: boolean;
  primary: DatabaseTargetStatus;
  backup: DatabaseTargetStatus;
}

export function createPgPoolOptions(connectionString: string) {
  const isServerless = process.env['VERCEL'] === '1';
  const isTest = process.env['NODE_ENV'] === 'test';
  const needsSsl =
    connectionString.includes('supabase.co') ||
    connectionString.includes('supabase.com') ||
    connectionString.includes('sslmode=require');
  return {
    connectionString,
    max: isServerless ? 10 : 12,
    idleTimeoutMillis: isServerless ? 10_000 : 30_000,
    connectionTimeoutMillis: isTest ? 1_500 : isServerless ? 10_000 : 15_000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  };
}

@Injectable()
export class DualSupabaseService implements QueryExecutor, OnModuleDestroy {
  private readonly logger = new Logger(DualSupabaseService.name);
  private readonly cfg: ApiConfig;
  private primaryPool: Pool | null = null;
  private backupPool: Pool | null = null;
  private activeTarget: ActiveDatabaseTarget;
  private primarySimulatedDown = false;
  private mirrorChain: Promise<void> = Promise.resolve();

  constructor(@Optional() configOverride?: ApiConfig) {
    this.cfg =
      configOverride && 'jwtAccessSecret' in configOverride ? configOverride : loadApiConfig();
    this.activeTarget = this.cfg.activeDb;
    if (this.cfg.databaseUrlPrimary) {
      this.primaryPool = new Pool(createPgPoolOptions(this.cfg.databaseUrlPrimary));
    }
    if (this.cfg.databaseUrlBackup) {
      this.backupPool = new Pool(createPgPoolOptions(this.cfg.databaseUrlBackup));
    }
  }

  static createWithConfig(cfg: ApiConfig): DualSupabaseService {
    return new DualSupabaseService(cfg);
  }

  isConfigured(): boolean {
    return Boolean(this.primaryPool || this.backupPool);
  }

  getActiveTarget(): ActiveDatabaseTarget {
    return this.activeTarget;
  }

  isPrimarySimulatedDown(): boolean {
    return this.primarySimulatedDown;
  }

  setPrimarySimulatedDown(disabled: boolean): void {
    this.primarySimulatedDown = disabled;
  }

  switchActiveDb(target: ActiveDatabaseTarget): void {
    if (target === 'backup' && !this.backupPool) {
      throw new Error('Cannot switch to backup database: DATABASE_URL_BACKUP is not configured.');
    }
    if (target === 'primary' && !this.primaryPool) {
      throw new Error('Cannot switch to primary database: DATABASE_URL_PRIMARY is not configured.');
    }
    this.activeTarget = target;
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: R[]; rowCount: number }> {
    const activePool = this.getPool(this.activeTarget);
    if (!activePool) {
      throw new Error(
        'No Postgres database configured (DATABASE_URL_PRIMARY / DATABASE_URL_BACKUP empty).',
      );
    }

    try {
      if (this.activeTarget === 'primary' && this.primarySimulatedDown) {
        throw new Error('Primary database manually disabled for failover test.');
      }
      const res: QueryResult<R> = await activePool.query<R>(sql, params);
      return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
    } catch (err) {
      if (
        this.cfg.dbAutoFailover &&
        this.activeTarget === 'primary' &&
        this.backupPool &&
        this.isFailoverWorthyError(err)
      ) {
        this.logger.warn(
          `Primary Supabase query failed (${(err as Error).message}); failing over to backup.`,
        );
        this.activeTarget = 'backup';
        const res: QueryResult<R> = await this.backupPool.query<R>(sql, params);
        return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
      }
      throw err;
    }
  }

  private isFailoverWorthyError(err: unknown): boolean {
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === 'string') {
      // Deterministic SQLSTATE data, constraint, and syntax/schema errors (22*, 23*, 42*)
      // must surface cleanly rather than triggering a false failover to backup.
      if (code.startsWith('22') || code.startsWith('23') || code.startsWith('42')) {
        return false;
      }
    }
    return true;
  }

  /**
   * Writes to active Supabase database (auto-failing over if Primary is unreachable),
   * and strictly serializes FIFO mirrors of the same idempotent SQL to Backup when on Primary.
   */
  async writeWithMirror(sql: string, params: unknown[] = []): Promise<void> {
    if (!this.isConfigured()) return;
    await this.query(sql, params);

    if (this.activeTarget === 'primary' && this.backupPool) {
      const pool = this.backupPool;
      this.mirrorChain = this.mirrorChain
        .then(() => pool.query(sql, params))
        .then(() => undefined)
        .catch((err) => {
          this.logger.warn(
            `Backup mirror write failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  }

  async flushPendingMirrors(): Promise<void> {
    await this.mirrorChain;
  }

  async checkHealth(): Promise<DualDatabaseHealth> {
    if (!this.isConfigured()) {
      return {
        mode: 'in-memory',
        activeDb: this.activeTarget,
        autoFailover: this.cfg.dbAutoFailover,
        primarySimulatedDown: this.primarySimulatedDown,
        primary: { configured: false, reachable: false, latencyMs: null },
        backup: { configured: false, reachable: false, latencyMs: null },
      };
    }

    const [primary, backup] = await Promise.all([
      this.primarySimulatedDown
        ? Promise.resolve<DatabaseTargetStatus>({
            configured: Boolean(this.primaryPool),
            reachable: false,
            latencyMs: 0,
            error: 'Manually disabled (failover test)',
          })
        : this.probePool(this.primaryPool),
      this.probePool(this.backupPool),
    ]);

    return {
      mode: 'postgres',
      activeDb: this.activeTarget,
      autoFailover: this.cfg.dbAutoFailover,
      primarySimulatedDown: this.primarySimulatedDown,
      primary,
      backup,
    };
  }

  private getPool(target: ActiveDatabaseTarget): Pool | null {
    return target === 'backup' ? this.backupPool : this.primaryPool;
  }

  private async probePool(pool: Pool | null): Promise<DatabaseTargetStatus> {
    if (!pool) {
      return { configured: false, reachable: false, latencyMs: null };
    }
    const start = Date.now();
    try {
      await pool.query('SELECT 1');
      return { configured: true, reachable: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Probe failed',
      };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.flushPendingMirrors();
    await Promise.all([this.primaryPool?.end(), this.backupPool?.end()]);
  }
}
