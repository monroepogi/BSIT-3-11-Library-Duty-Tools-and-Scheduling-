import mod from '../dist/apps/api/vercel.mjs';

const vercelHandler = mod?.default ?? mod;

export default async function handler(req, res) {
  return vercelHandler(req, res);
}
