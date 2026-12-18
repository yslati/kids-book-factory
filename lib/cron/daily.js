// GET /api/cron/daily
// Vercel cron (vercel.json): once a day, between 06:00 and 06:59 UTC, posts
// - yesterday's storefront totals (UTC day) to #events, after any earlier days
//   a skipped run missed (lib/daily-summary.js);
// - the Higgsfield, fal and OpenAI account checks, each to its own channel
//   (lib/higgsfield-feed.js, lib/fal-feed.js, lib/openai-feed.js).
// It also restarts books whose next step was never queued and copies Gelato
// tracking the webhook missed to Shopify (lib/book/job.js).
// All run side by side and one failing doesn't stop the others. A repeated
// run the same UTC day posts nothing twice.
// Vercel sends "Authorization: Bearer $CRON_SECRET"; with that header,
// ?day=YYYY-MM-DD posts only that day's totals again, and ?force=1 runs the
// account checks again.

import { getRedis } from '../redis.js';
import { readDay } from '../event-stats.js';
import { eventsChannelOn, postSummary } from '../event-feed.js';
import { postDueSummaries } from '../daily-summary.js';
import { falConfigured } from '../fal.js';
import { falChannelOn, runFalCheck } from '../fal-feed.js';
import { higgsfieldConfigured } from '../higgsfield.js';
import { higgsfieldChannelOn, runHiggsfieldCheck } from '../higgsfield-feed.js';
import { openaiConfigured } from '../openai.js';
import { openaiChannelOn, runOpenAICheck } from '../openai-feed.js';
import { resumeStalled, syncUntracked } from '../book/job.js';
import { falInChain, higgsfieldChain, openaiChain, openaiInChain } from '../generate.js';
import { cronAuthorized } from '../cron-auth.js';

async function summaries(redis) {
  // Before anything counts as summarised.
  if (!eventsChannelOn()) return { error: 'discord-not-configured' };
  const days = await postDueSummaries(redis);
  if (!days) return { skipped: 'already-running' };
  // A post Discord didn't take in time is saved and sent later (lib/discord.js).
  for (const d of days.filter((d) => !d.sent)) console.warn('[daily] summary of ' + d.day + ' not sent right away (see above); it goes out later');
  return { days };
}

async function accountCheck(name, channelOn, configured, run) {
  if (!channelOn()) return { error: 'discord-not-configured' };
  if (!configured()) return { error: name + '-not-configured' };
  const result = await run();
  if (!result) return { skipped: 'already-ran' };
  if (!result.posted) console.warn('[daily] not every ' + name + ' message went out right away; they are sent later');
  return result;
}

// Runs every job at once; a job that throws becomes { error } in the result.
export async function runAll(jobs) {
  const names = Object.keys(jobs);
  const settled = await Promise.allSettled(names.map(async (name) => jobs[name]()));
  return Object.fromEntries(names.map((name, i) => {
    const { value, reason } = settled[i];
    const result = value || { error: String((reason && reason.message) || reason) };
    if (result.error) console.error('[daily] ' + name + ' failed:', reason || result.error);
    return [name, result];
  }));
}

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });

  const asked = String((req.query && req.query.day) || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
    if (!eventsChannelOn()) return res.status(503).json({ error: 'discord-not-configured' });
    const posted = Boolean(await postSummary(await readDay(redis, asked)));
    if (!posted) console.warn('[daily] summary of ' + asked + ' not posted');
    return res.status(posted ? 200 : 502).json({ day: asked, posted });
  }

  const force = String((req.query && req.query.force) || '') === '1';
  const results = await runAll({
    summary: () => summaries(redis),
    higgsfield: () => accountCheck('higgsfield', higgsfieldChannelOn, higgsfieldConfigured, () => runHiggsfieldCheck(redis, higgsfieldChain(), { force })),
    fal: () => accountCheck('fal', falChannelOn, falConfigured, () => runFalCheck(redis, { inChain: falInChain(), force })),
    openai: () => accountCheck('openai', openaiChannelOn, openaiConfigured, () => runOpenAICheck(redis, openaiChain(), { inChain: openaiInChain(), force })),
    books: async () => ({ resumed: await resumeStalled(redis) }),
    tracking: async () => ({ tracked: await syncUntracked(redis) })
  });
  return res.status(Object.values(results).some((r) => r.error) ? 500 : 200).json(results);
}
