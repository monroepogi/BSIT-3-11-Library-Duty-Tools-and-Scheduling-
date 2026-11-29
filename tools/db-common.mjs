import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';

export function loadEnvFile() {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
}

export function resolveTargets(argv = process.argv.slice(2)) {
  loadEnvFile();
  const targetArg = argv.find((a) => a.startsWith('--target='))?.split('=')[1] ?? 'all';
  const primaryUrl = (process.env['DATABASE_URL_PRIMARY'] ?? '').trim();
  const backupUrl = (process.env['DATABASE_URL_BACKUP'] ?? '').trim();

  const targets = [];
  if ((targetArg === 'primary' || targetArg === 'all' || targetArg === 'both') && primaryUrl) {
    targets.push({ name: 'primary', url: primaryUrl });
  }
  if ((targetArg === 'backup' || targetArg === 'all' || targetArg === 'both') && backupUrl) {
    targets.push({ name: 'backup', url: backupUrl });
  }

  if (targets.length === 0) {
    console.error(
      'No target Supabase Postgres URLs found. Set DATABASE_URL_PRIMARY and/or DATABASE_URL_BACKUP in .env.',
    );
    process.exit(1);
  }
  return targets;
}

export function createTargetPool(connectionString) {
  const needsSsl =
    connectionString.includes('supabase.co') ||
    connectionString.includes('supabase.com') ||
    connectionString.includes('sslmode=require');
  return new Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 8000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}
