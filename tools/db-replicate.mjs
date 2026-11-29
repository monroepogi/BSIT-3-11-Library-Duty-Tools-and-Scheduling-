import { createTargetPool, loadEnvFile } from './db-common.mjs';

loadEnvFile();
const primaryUrl = (process.env['DATABASE_URL_PRIMARY'] ?? '').trim();
const backupUrl = (process.env['DATABASE_URL_BACKUP'] ?? '').trim();

if (!primaryUrl || !backupUrl) {
  console.error('Both DATABASE_URL_PRIMARY and DATABASE_URL_BACKUP must be set in .env to replicate.');
  process.exit(1);
}

// Replicate tables in foreign-key dependency order from Primary -> Backup
const TABLES = [
  'users',
  'devices',
  'sessions',
  'trust_keys',
  'semesters',
  'sections',
  'section_members',
  'schedule_templates',
  'shifts',
  'duty_certificates',
  'student_pass_certificates',
  'attendance',
  'tasks',
  'swap_requests',
  'leave_requests',
  'request_events',
  'attachments',
  'visitor_logs',
  'baggage_records',
  'paper_loans',
  'hour_caps',
  'sync_batches',
  'discrepancies',
  'audit_log',
  'change_ledger',
];

const primary = createTargetPool(primaryUrl);
const backup = createTargetPool(backupUrl);

try {
  const bClient = await backup.connect();
  try {
    await bClient.query('BEGIN');
    for (const table of TABLES) {
      const { rows } = await primary.query(`SELECT * FROM public.${table}`);
      if (rows.length === 0) continue;
      const cols = Object.keys(rows[0]);
      const colList = cols.map((c) => `"${c}"`).join(', ');
      const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
      for (const row of rows) {
        const values = cols.map((c) => row[c]);
        await bClient.query(
          `INSERT INTO public.${table} (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        );
      }
      console.log(`[replicate] Synced ${rows.length} rows -> backup.${table}`);
    }
    await bClient.query('COMMIT');
    console.log('[replicate] Primary -> Backup replication complete.');
  } catch (err) {
    await bClient.query('ROLLBACK');
    throw err;
  } finally {
    bClient.release();
  }
} finally {
  await primary.end();
  await backup.end();
}
