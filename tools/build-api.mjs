import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsxRequire = createRequire(require.resolve('tsx/package.json'));
const esbuild = tsxRequire('esbuild');

execSync('node node_modules/typescript/bin/tsc -p apps/api/tsconfig.app.json --noEmit', {
  stdio: 'inherit',
});

mkdirSync('dist/apps/api', { recursive: true });

const commonEsbuildOptions = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  tsconfig: 'apps/api/tsconfig.app.json',
  packages: 'external',
  sourcemap: true,
  alias: {
    '@vits/shared-types': './libs/shared-types/src/index.ts',
    '@vits/shared-crypto': './libs/shared-crypto/src/index.ts',
  },
};

await esbuild.build({
  ...commonEsbuildOptions,
  entryPoints: ['apps/api/src/main.ts'],
  outfile: 'dist/apps/api/main.cjs',
});

await esbuild.build({
  ...commonEsbuildOptions,
  format: 'esm',
  outfile: 'dist/apps/api/vercel.mjs',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  entryPoints: ['apps/api/src/vercel.ts'],
});

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
console.log(`Built ${pkg.name} API bundles -> dist/apps/api/main.cjs & dist/apps/api/vercel.mjs`);
