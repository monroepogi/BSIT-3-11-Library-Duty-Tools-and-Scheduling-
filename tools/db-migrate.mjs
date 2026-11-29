import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTargetPool, resolveTargets } from './db-common.mjs';

const migrationsDir = resolve(process.cwd(), 'infra/supabase/migrations');
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

for (const target of resolveTargets()) {
  const pool = createTargetPool(target.url);
  try {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.vits_schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);

      for (const file of files) {
        const applied = await client.query(
          'SELECT 1 FROM public.vits_schema_migrations WHERE version = $1',
          [file],
        );
        if (applied.rowCount > 0) {
          console.log(`[${target.name}] Skip already applied migration: ${file}`);
          continue;
        }
        const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            'INSERT INTO public.vits_schema_migrations (version) VALUES ($1)',
            [file],
          );
          await client.query('COMMIT');
          console.log(`[${target.name}] Applied migration: ${file}`);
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
}
