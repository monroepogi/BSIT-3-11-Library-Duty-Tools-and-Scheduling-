import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTargetPool, resolveTargets } from './db-common.mjs';

const seedSql = readFileSync(resolve(process.cwd(), 'infra/supabase/seed.sql'), 'utf8');

for (const target of resolveTargets()) {
  const pool = createTargetPool(target.url);
  try {
    await pool.query(seedSql);
    console.log(`[${target.name}] Seeded baseline data successfully.`);
  } finally {
    await pool.end();
  }
}
