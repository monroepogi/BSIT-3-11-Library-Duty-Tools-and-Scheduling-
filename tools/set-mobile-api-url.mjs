import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const rawUrl = (process.argv[2] ?? '').trim().replace(/\/+$/, '');
if (!rawUrl || !/^https?:\/\/[^/\s]+/i.test(rawUrl)) {
  console.error('Usage: node tools/set-mobile-api-url.mjs https://<your-project>.vercel.app');
  process.exit(1);
}

const targetPath = resolve(process.cwd(), 'apps/mobile/src/environments/environment.prod.ts');
const content = readFileSync(targetPath, 'utf8');
const updated = content.replace(/apiBaseUrl:\s*'[^']*'/, `apiBaseUrl: '${rawUrl}'`);

if (updated === content && !content.includes(`apiBaseUrl: '${rawUrl}'`)) {
  console.error('Could not locate apiBaseUrl field in apps/mobile/src/environments/environment.prod.ts');
  process.exit(1);
}

writeFileSync(targetPath, updated, 'utf8');
console.log(`Updated mobile production apiBaseUrl -> ${rawUrl}`);
console.log('Next: run "pnpm build:mobile" and "pnpm cap:sync", then assemble your Android APK.');
