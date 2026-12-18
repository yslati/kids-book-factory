// GET /api/cron/daily
// The only Vercel cron (vercel.json): every daily job, once a day at 06:00 UTC.
// JOBS below is the list; docs/daily-cron.md explains each one.
//
// Jobs run side by side, except the ones that call Shopify: those take turns,
// so together they stay within its API rate limit. A job that fails or passes
// LIMIT_MS doesn't stop the others; the run then answers 500, which reports it
// to #logs. Every job is safe to run again the same day.
//
// Vercel sends "Authorization: Bearer $CRON_SECRET". With that header, by hand:
//   ?only=covers,tracking  runs just those jobs
//   ?force=1               repeats account checks already done today
//   ?all=1                 covers: goes over every order, not the last week's
//   ?day=YYYY-MM-DD        only posts that day's storefront totals again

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
import { flushPendingCovers } from '../cover-store.js';
import { keepOrderedCovers } from '../ordered-covers.js';
import { syncHardcoverOffer } from '../hardcover-offer.js';
import { resumeStalled, syncUntracked } from '../book/job.js';
import { falInChain, higgsfieldChain, openaiChain, openaiInChain } from '../generate.js';
import { cronAuthorized } from '../cron-auth.js';

// The Shopify jobs in turn, each at its limit, still fit the function's 300 s.
const LIMIT_MS = 90000;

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

async function covers(redis, all) {
  const pending = await flushPendingCovers(redis, { waits: [0, 1000, 3000] });
  return { ...pending, ordered: await keepOrderedCovers({ all }) };
}

// Each job: run({ redis, force, all }) resolves what it did, or { error }.
// shopify: it calls Shopify's Admin API, so it takes turns with the others that do.
export const JOBS = {
  summary: { run: ({ redis }) => summaries(redis) },
  higgsfield: { run: ({ redis, force }) => accountCheck('higgsfield', higgsfieldChannelOn, higgsfieldConfigured, () => runHiggsfieldCheck(redis, higgsfieldChain(), { force })) },
  fal: { run: ({ redis, force }) => accountCheck('fal', falChannelOn, falConfigured, () => runFalCheck(redis, { inChain: falInChain(), force })) },
  openai: { run: ({ redis, force }) => accountCheck('openai', openaiChannelOn, openaiConfigured, () => runOpenAICheck(redis, openaiChain(), { inChain: openaiInChain(), force })) },
  books: { run: async ({ redis }) => ({ resumed: await resumeStalled(redis) }) },
  tracking: { shopify: true, run: async ({ redis }) => ({ tracked: await syncUntracked(redis) }) },
  'hardcover-offer': { shopify: true, run: ({ redis }) => syncHardcoverOffer({ redis }) },
  covers: { shopify: true, run: ({ redis, all }) => covers(redis, all) }
};

async function runJob(name, job, context, limitMs) {
  const startedAt = Date.now();
  let timer;
  let result;
  let cause;
  try {
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, limitMs, { error: 'timeout after ' + limitMs / 1000 + ' s' }); });
    result = await Promise.race([job.run(context), limit]);
  } catch (err) {
    cause = err;
    result = { error: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
  if (result.error) console.error('[daily] ' + name + ' failed:', cause || result.error);
  return { ...result, ms: Date.now() - startedAt };
}

// Runs the jobs and resolves each one's result by name, with its time in ms.
export async function runAll(jobs, context = {}, { limitMs = LIMIT_MS } = {}) {
  const results = {};
  const run = async (name) => { results[name] = await runJob(name, jobs[name], context, limitMs); };
  const names = Object.keys(jobs);
  const inTurn = async () => {
    for (const name of names.filter((n) => jobs[n].shopify)) await run(name);
  };
  await Promise.all([inTurn(), ...names.filter((n) => !jobs[n].shopify).map(run)]);
  return results;
}

// The jobs ?only= names (all of them without it), or null for an unknown name.
export function pickJobs(only) {
  const names = String(only || '').split(',').map((n) => n.trim()).filter(Boolean);
  if (!names.length) return JOBS;
  if (names.some((n) => !Object.hasOwn(JOBS, n))) return null;
  return Object.fromEntries(names.map((n) => [n, JOBS[n]]));
}

// Run by api/cron/[job].js, which reports it.

export async function handler(req, res) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const redis = getRedis();
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });

  const query = req.query || {};
  const asked = String(query.day || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
    if (!eventsChannelOn()) return res.status(503).json({ error: 'discord-not-configured' });
    const posted = Boolean(await postSummary(await readDay(redis, asked)));
    if (!posted) console.warn('[daily] summary of ' + asked + ' not posted');
    return res.status(posted ? 200 : 502).json({ day: asked, posted });
  }

  const jobs = pickJobs(query.only);
  if (!jobs) return res.status(400).json({ error: 'unknown-job', jobs: Object.keys(JOBS) });
  const results = await runAll(jobs, { redis, force: query.force === '1', all: query.all === '1' });
  console.log('[daily] ' + JSON.stringify(results));
  return res.status(Object.values(results).some((r) => r.error) ? 500 : 200).json(results);
}
