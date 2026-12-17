// GET /api/cron/hardcover-offer
// Brings the "2nd hardcover" automatic discounts in step with the theme's
// Second book offer settings (lib/hardcover-offer.js). Two callers:
// - Vercel cron (vercel.json), once a day, a safety net for a missed webhook
//   ("Authorization: Bearer $CRON_SECRET", JSON reply).
// - The sync link in theme settings (GET /offer-sync, no secret): a small page
//   saying what the discounts now are. A run only makes Shopify match the
//   published theme, so opening it can't change the offer; one run per 15 s
//   at most, others see the last result.

import { getRedis } from '../redis.js';
import { cronAuthorized } from '../cron-auth.js';
import { syncHardcoverOffer } from '../hardcover-offer.js';

const LINK_KEY = 'kbf:hardcover-offer:link';
const LAST_KEY = 'kbf:hardcover-offer:last';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function summary(result) {
  if (!result) return 'No sync has run yet. Reload in a few seconds.';
  if (result.skipped) return 'A sync is running right now. Reload in a few seconds.';
  if (!result.on) return 'The offer is off in the published theme, so its discounts are switched off.';
  return `The offer is on: ${result.percent}% off a 2nd hardcover, ${result.hardcovers} hardcovers in ${result.discounts} discounts.`;
}

function page(lines) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Second book offer</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}</style></head>
<body><h1>Second book offer</h1>${lines.map((l) => '<p>' + esc(l) + '</p>').join('')}
<p>Theme settings count once they are saved in the published theme.</p></body></html>`;
}

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  const redis = getRedis();
  if (cronAuthorized(req)) {
    const result = await syncHardcoverOffer({ redis });
    if (result.done && result.done.length) console.log('[hardcover-offer] ' + JSON.stringify(result.done));
    return res.status(200).json(result);
  }
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });
  let result = await redis.get(LAST_KEY);
  let changes = 'The last sync was a few seconds ago, so nothing new was run.';
  if (await redis.set(LINK_KEY, 1, { nx: true, ex: 15 })) {
    result = await syncHardcoverOffer({ redis });
    if (!result.skipped) await redis.set(LAST_KEY, result, { ex: 86400 });
    const done = result.done || [];
    changes = done.length ? 'Updated just now: ' + done.map((d) => d.action).join(', ') + '.' : 'Everything already matched, so nothing changed.';
    if (done.length) console.log('[hardcover-offer] link ' + JSON.stringify(done));
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(page([summary(result), changes]));
}
