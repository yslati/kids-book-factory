// Requests-sheet changes wait in one Redis list and a single writer sends
// them in order. Requests no longer pile up on the Apps Script lock and time
// out, and a change the sheet can't take now stays queued for the next writer
// instead of being dropped.

import { randomUUID } from 'node:crypto';

export const QUEUE_KEY = 'sheet:queue';
export const LOCK_KEY = 'sheet:writer';
// A writer starts calls for DRAIN_MS, each capped by the sheet's 10 s timeout,
// so it never holds the lock this long; a writer that dies frees it here.
const LOCK_MS = 60000;
const DRAIN_MS = 20000;
// The Apps Script takes at most this many rows per call (MAX_ROWS there).
export const MAX_ROWS = 50;
const READ = 50;
// Answers that will never succeed: the change is dropped instead of retried.
// 'forbidden' isn't here, so a wrong secret holds the changes until it's fixed.
const FINAL = ['bad-json', 'bad-tab', 'bad-rows', 'bad-update', 'not-found'];

// Frees the lock if this writer still holds it; returns how many changes wait.
const RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('del', KEYS[1]) end return redis.call('llen', KEYS[2])";

function isFinal(result) {
  return FINAL.includes(result.error) && (!result.status || result.status === 200);
}

// The call for the change at jobs[i], merging the appends to the same tab
// right after it. Returns { payload, count }.
export function nextCall(jobs, i) {
  const job = jobs[i];
  if (!job.rows) return { payload: { tab: job.tab, update: job.update }, count: 1 };
  const rows = [...job.rows];
  let j = i + 1;
  while (j < jobs.length && jobs[j].rows && jobs[j].tab === job.tab && rows.length + jobs[j].rows.length <= MAX_ROWS) {
    rows.push(...jobs[j].rows);
    j++;
  }
  return { payload: { tab: job.tab, rows }, count: j - i };
}

// Sends waiting changes until the list is empty (false) or a call fails or
// time runs out (true: stop, the rest waits for the next writer).
async function sendWaiting(redis, hooks, started) {
  for (;;) {
    const jobs = await redis.lrange(QUEUE_KEY, 0, READ - 1);
    if (!jobs.length) return false;
    for (let i = 0; i < jobs.length;) {
      if (hooks.now() - started > DRAIN_MS || !hooks.canSend()) return true;
      const { payload, count } = nextCall(jobs, i);
      const result = await hooks.send(payload);
      if (!result.ok && !isFinal(result)) {
        await hooks.onWait(result, jobs[i], await redis.llen(QUEUE_KEY));
        return true;
      }
      if (!result.ok) await hooks.onDrop(result, jobs[i]);
      await redis.ltrim(QUEUE_KEY, count, -1);
      i += count;
    }
  }
}

// Sends what's waiting unless another request already is. After letting go,
// it looks again, so a change queued while it was finishing isn't stranded.
export async function drainSheet(redis, hooks) {
  const started = hooks.now();
  const token = randomUUID();
  while (await redis.set(LOCK_KEY, token, { nx: true, px: LOCK_MS })) {
    let stopped = true;
    let waiting = 0;
    try {
      stopped = await sendWaiting(redis, hooks, started);
    } finally {
      waiting = Number(await redis.eval(RELEASE, [LOCK_KEY, QUEUE_KEY], [token]));
    }
    if (stopped || !waiting) return;
  }
}

// Queues a change ({ tab, rows } or { tab, update }) and sends what's
// waiting. False when Redis can't take it, so the caller writes it directly;
// once queued, a sending problem is logged and the change stays queued.
export async function queueChange(redis, job, hooks) {
  try {
    await redis.rpush(QUEUE_KEY, job);
  } catch (e) {
    console.warn('[sheet] queue unavailable, writing directly:', (e && e.message) || e);
    return false;
  }
  try {
    await drainSheet(redis, hooks);
  } catch (e) {
    console.warn('[sheet] queue not drained:', (e && e.message) || e);
  }
  return true;
}
