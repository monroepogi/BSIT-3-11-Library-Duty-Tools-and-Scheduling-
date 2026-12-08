import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deriveEd25519PublicKey, generateEd25519Keypair } from '@vits/shared-crypto';

let envLoaded = false;

export function loadWorkspaceEnvFile(cwd: string = process.cwd()): void {
  if (envLoaded) return;
  envLoaded = true;
  const envPath = resolve(cwd, '.env');
  if (!existsSync(envPath)) return;

  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const rawVal = line.slice(eqIdx + 1).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;
    if (process.env[key] === undefined) {
      process.env[key] = unquoted;
    }
  }
}

export type ActiveDatabaseTarget = 'primary' | 'backup';

export interface ApiConfig {
  nodeEnv: string;
  port: number;
  corsOrigins: string[];
  libraryTimezone: string;
  jwtAccessSecret: string;
  jwtRefreshSecret: string;
  jwtAccessTtlSec: number;
  jwtRefreshTtlDays: number;
  trustKid: string;
  trustPrivateKeyB64: string;
  trustPublicKeyB64: string;
  databaseUrlPrimary: string;
  databaseUrlBackup: string;
  activeDb: ActiveDatabaseTarget;
  dbAutoFailover: boolean;
  dwTarget: ActiveDatabaseTarget;
  etlReloadDays: number;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  supabaseStorageBucket: string;
}

export function loadApiConfig(): ApiConfig {
  loadWorkspaceEnvFile();

  const nodeEnv = process.env['NODE_ENV'] ?? 'development';
  const isProd = nodeEnv === 'production';

  const jwtAccessSecret =
    process.env['JWT_ACCESS_SECRET'] ??
    (isProd ? '' : 'vits-dev-access-secret-change-in-production-32chars');
  const jwtRefreshSecret =
    process.env['JWT_REFRESH_SECRET'] ??
    (isProd ? '' : 'vits-dev-refresh-secret-change-in-production-32chars');

  if (isProd && (jwtAccessSecret.length < 24 || jwtRefreshSecret.length < 24)) {
    throw new Error(
      'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be set (>= 24 chars) in production.',
    );
  }

  let trustPrivateKeyB64 = process.env['TRUST_PRIVATE_KEY_B64'] ?? '';
  let trustPublicKeyB64 = process.env['TRUST_PUBLIC_KEY_B64'] ?? '';
  if (!trustPrivateKeyB64) {
    if (isProd) {
      throw new Error('TRUST_PRIVATE_KEY_B64 must be configured in production.');
    }
    const generated = generateEd25519Keypair();
    trustPrivateKeyB64 = generated.privateKeyB64;
    trustPublicKeyB64 = generated.publicKeyB64;
  } else if (!trustPublicKeyB64) {
    trustPublicKeyB64 = deriveEd25519PublicKey(trustPrivateKeyB64);
  }

  const rawOrigins =
    process.env['CORS_ORIGIN'] ?? 'http://localhost:4200,http://localhost:4300,http://localhost:8100';
  const originSet = new Set(
    rawOrigins
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
  // Always allow Capacitor Android/iOS WebView origins so the installed APK can talk to Vercel/API
  originSet.add('https://localhost');
  originSet.add('capacitor://localhost');
  originSet.add('http://localhost');
  const vercelUrl = (process.env['VERCEL_URL'] ?? '').trim();
  if (vercelUrl) {
    originSet.add(vercelUrl.startsWith('http') ? vercelUrl : `https://${vercelUrl}`);
  }
  const corsOrigins = Array.from(originSet);

  const rawActiveDb = (process.env['ACTIVE_DB'] ?? 'primary').trim().toLowerCase();
  const activeDb: ActiveDatabaseTarget = rawActiveDb === 'backup' ? 'backup' : 'primary';
  const rawDwTarget = (process.env['DW_TARGET'] ?? 'backup').trim().toLowerCase();
  const dwTarget: ActiveDatabaseTarget = rawDwTarget === 'primary' ? 'primary' : 'backup';
  const etlReloadDays = Math.max(1, Number(process.env['ETL_RELOAD_DAYS'] ?? 14) || 14);

  const rawPrimary = (process.env['DATABASE_URL_PRIMARY'] ?? '').trim();
  const rawBackup = (process.env['DATABASE_URL_BACKUP'] ?? '').trim();
  const shouldSwapFasterBackup =
    rawPrimary.includes('ap-south-1') && rawBackup.includes('eu-west-2');
  const databaseUrlPrimary = shouldSwapFasterBackup ? rawBackup : rawPrimary;
  const databaseUrlBackup = shouldSwapFasterBackup ? rawPrimary : rawBackup;

  return {
    nodeEnv,
    port: Number(process.env['PORT'] ?? 3000) || 3000,
    corsOrigins,
    libraryTimezone: process.env['LIBRARY_TIMEZONE'] ?? 'Asia/Manila',
    jwtAccessSecret,
    jwtRefreshSecret,
    jwtAccessTtlSec: Number(process.env['JWT_ACCESS_TTL_SEC'] ?? 900) || 900,
    jwtRefreshTtlDays: Number(process.env['JWT_REFRESH_TTL_DAYS'] ?? 14) || 14,
    trustKid: process.env['TRUST_KEY_KID'] ?? 'vits-ed25519-dev-1',
    trustPrivateKeyB64,
    trustPublicKeyB64,
    databaseUrlPrimary,
    databaseUrlBackup,
    activeDb,
    dbAutoFailover: process.env['DB_AUTO_FAILOVER'] === 'true',
    dwTarget,
    etlReloadDays,
    supabaseUrl: (process.env['SUPABASE_URL'] ?? '').trim(),
    supabaseServiceRoleKey: (
      process.env['SUPABASE_SECRET_KEY'] ??
      process.env['SUPABASE_SERVICE_ROLE_KEY'] ??
      ''
    ).trim(),
    supabaseStorageBucket: (process.env['SUPABASE_STORAGE_BUCKET'] ?? 'vits-private').trim(),
  };
}
