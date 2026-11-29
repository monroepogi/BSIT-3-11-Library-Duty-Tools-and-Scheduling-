import { execSync } from 'node:child_process';

execSync(
  'node node_modules/tsx/dist/cli.mjs --tsconfig apps/api/tsconfig.app.json apps/api/src/openapi-export.ts',
  { stdio: 'inherit' },
);
