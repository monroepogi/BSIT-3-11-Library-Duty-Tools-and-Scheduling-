import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mod = require('../dist/apps/api/vercel.cjs');
const vercelHandler = mod.default ?? mod;

export default async function handler(req, res) {
  return vercelHandler(req, res);
}
