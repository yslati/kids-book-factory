// GET /api/cron/upload-reminders
// Vercel cron (vercel.json): once a day, posts in each customer's
// #customer-upload forum post when their link expired since the last run
// without a single photo, so the team can follow up in chat. Links ended
// with the Expire button are left out. Vercel sends "Authorization: Bearer
// $CRON_SECRET".

import { getRedis } from '../redis.js';
import { cronAuthorized } from '../cron-auth.js';
import { COLORS, postToDiscord } from '../discord.js';
import { unusedExpired } from '../customer-upload.js';
import { linkNote } from '../customer-upload-handler.js';

export function reminderMessage({ code, link }) {
  const message = linkNote(code, link, '⏰ Link expired with no photos', COLORS.warn);
  message.embeds[0].footer = { text: 'Ask them in chat; /btk upload makes a new link into the same folder' };
  return message;
}

// Run by api/cron/[job].js, which reports it.
export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });
  const unused = await unusedExpired(redis);
  await Promise.all(unused.map((u) => postToDiscord('uploads', reminderMessage(u))));
  return res.status(200).json({ unused: unused.length });
}
