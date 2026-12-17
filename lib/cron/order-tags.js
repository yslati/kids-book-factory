// GET /api/cron/order-tags
// Vercel cron (vercel.json): every 10 minutes, retags the #orders posts whose
// order moved on (lib/order-tags.js).
// Vercel sends "Authorization: Bearer $CRON_SECRET".

import { getRedis } from '../redis.js';
import { cronAuthorized } from '../cron-auth.js';
import { refreshOrderTags } from '../order-tags.js';

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });
  return res.status(200).json(await refreshOrderTags(redis));
}
