// GET /api/cron/upload-reminders
// Vercel cron (vercel.json): once a day, lists in #customer-upload the upload
// links that expired since the last run without a single photo, so the team
// can follow up in chat. Links ended with the Expire button are left out.
// Vercel sends "Authorization: Bearer $CRON_SECRET".

import { getRedis } from '../redis.js';
import { cronAuthorized } from '../cron-auth.js';
import { COLORS, code, customerLink, finish, plain, postToDiscord } from '../discord.js';
import { displayName, unusedExpired } from '../customer-upload.js';

const MAX_LINES = 20;

export function reminderMessage(unused) {
  const lines = unused.slice(0, MAX_LINES).map(({ link }) =>
    '• **' + plain(displayName(link)) + '** ' + code('customer/' + link.folder + '/', 80) +
    ' · expired <t:' + Math.floor(Number(link.expiresAt) / 1000) + ':R>' +
    (link.customer ? ' · ' + customerLink(link.customer) : '') +
    (link.by ? ' · made by ' + plain(link.by) : ''));
  return {
    embeds: [finish({
      color: COLORS.warn,
      title: '⏰ ' + unused.length + (unused.length === 1 ? ' upload link' : ' upload links') + ' expired with no photos',
      description: lines.join('\n') + (unused.length > MAX_LINES ? '\n…and ' + (unused.length - MAX_LINES) + ' more' : ''),
      footer: { text: 'Ask them in chat; /btk upload makes a new link into the same folder' },
      timestamp: new Date().toISOString()
    })]
  };
}

// Run by api/cron/[job].js, which reports it.
export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });
  const unused = await unusedExpired(redis);
  if (unused.length) await postToDiscord('uploads', reminderMessage(unused));
  return res.status(200).json({ unused: unused.length });
}
