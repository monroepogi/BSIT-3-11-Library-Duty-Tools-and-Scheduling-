import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

function runNode(args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
}

runNode(['tools/build-api.mjs']);
runNode(['tools/run-ng.mjs', 'build', 'admin']);
runNode([
  'tools/run-ng.mjs',
  'build',
  'mobile',
  '--base-href=/app/',
  '--output-path=dist/apps/mobile-web',
]);

const publicDir = path.join(root, 'dist', 'vercel-public');
const adminBrowserDir = path.join(root, 'dist', 'apps', 'admin', 'browser');
const mobileBrowserDir = path.join(root, 'dist', 'apps', 'mobile-web', 'browser');
const mobileDestDir = path.join(publicDir, 'app');

fs.rmSync(publicDir, { recursive: true, force: true });
fs.mkdirSync(publicDir, { recursive: true });
fs.cpSync(adminBrowserDir, publicDir, { recursive: true });
fs.cpSync(mobileBrowserDir, mobileDestDir, { recursive: true });

const adminIndexPath = path.join(publicDir, 'index.html');
const mobileIndexPath = path.join(mobileDestDir, 'index.html');
if (!fs.existsSync(adminIndexPath)) {
  throw new Error(`Missing Admin build output at ${adminIndexPath}`);
}
if (!fs.existsSync(mobileIndexPath)) {
  throw new Error(`Missing Mobile web build output at ${mobileIndexPath}`);
}
const mobileHtml = fs.readFileSync(mobileIndexPath, 'utf8');
if (!mobileHtml.includes('<base href="/app/">')) {
  throw new Error('Mobile web build index.html does not contain <base href="/app/">');
}

console.log('Built unified Vercel bundle -> dist/vercel-public (Admin at /, Mobile PWA at /app/)');
