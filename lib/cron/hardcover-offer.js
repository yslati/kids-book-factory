// GET /api/cron/hardcover-offer
// Vercel cron (vercel.json): every 15 minutes, makes the "2nd hardcover"
// automatic discounts match the theme's Second book offer settings and the
// current hardcovers (lib/hardcover-offer.js). Writes only what differs.
// Vercel sends "Authorization: Bearer $CRON_SECRET".

import { getRedis } from '../redis.js';
import { cronAuthorized } from '../cron-auth.js';
import { syncHardcoverOffer } from '../hardcover-offer.js';

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const result = await syncHardcoverOffer({ redis: getRedis() });
  if (result.done && result.done.length) console.log('[hardcover-offer] ' + JSON.stringify(result.done));
  return res.status(200).json(result);
}
