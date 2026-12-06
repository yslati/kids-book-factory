// GET /api/cron/covers
// Vercel cron (vercel.json): once a day, moves covers R2 refused when they
// were made from Upstash into R2 (lib/cover-store.js). Their /api/cover links
// then redirect to R2. Then copies the covers of the last week's orders to
// orders/ (lib/ordered-covers.js); ?all=1 does every order.
// Vercel sends "Authorization: Bearer $CRON_SECRET".

import { getRedis } from '../redis.js';
import { flushPendingCovers } from '../cover-store.js';
import { cronAuthorized } from '../cron-auth.js';
import { keepOrderedCovers } from '../ordered-covers.js';

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });
  const pending = await flushPendingCovers(redis, { waits: [0, 1000, 3000] });
  const all = String((req.query && req.query.all) || '') === '1';
  const ordered = await keepOrderedCovers({ all });
  return res.status(200).json({ ...pending, ordered });
}
