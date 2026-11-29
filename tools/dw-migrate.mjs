import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTargetPool, loadEnvFile } from './db-common.mjs';

loadEnvFile();

const argv = process.argv.slice(2);
const targetArg =
  argv.find((a) => a.startsWith('--target='))?.split('=')[1] ??
  (process.env['DW_TARGET'] ?? 'backup').trim().toLowerCase();

const url =
  targetArg === 'primary'
    ? (process.env['DATABASE_URL_PRIMARY'] ?? '').trim()
    : (process.env['DATABASE_URL_BACKUP'] ?? '').trim();

if (!url) {
  console.error(
    `Missing warehouse Postgres URI for --target=${targetArg}. Configure DATABASE_URL_${targetArg.toUpperCase()} in .env.`,
  );
  process.exit(1);
}

const migrationsDir = resolve(process.cwd(), 'infra/sql/dw');
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

const pool = createTargetPool(url);
try {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS dw;
      REVOKE ALL ON SCHEMA dw FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS dw.dw_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE dw.dw_schema_migrations ENABLE ROW LEVEL SECURITY;
      ALTER TABLE dw.dw_schema_migrations FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON TABLE dw.dw_schema_migrations FROM PUBLIC;
    `);

    for (const file of files) {
      const existing = await client.query(
        'SELECT 1 FROM dw.dw_schema_migrations WHERE version = $1',
        [file],
      );
      if ((existing.rowCount ?? 0) > 0) {
        console.log(`[dw:${targetArg}] Skip already applied migration: ${file}`);
        continue;
      }

      const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO dw.dw_schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING',
          [file],
        );
        await client.query('COMMIT');
        console.log(`[dw:${targetArg}] Applied DW migration: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
