// Run: node --test test/sheet-queue.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCK_KEY, MAX_ROWS, QUEUE_KEY, drainSheet, nextCall, queueChange } from '../lib/sheet-queue.js';

// The list, NX lock and release script the queue uses, in memory.
function fakeRedis() {
  const lists = new Map();
  const keys = new Map();
  const list = (key) => {
    if (!lists.has(key)) lists.set(key, []);
    return lists.get(key);
  };
  return {
    lists,
    keys,
    async rpush(key, value) {
      return list(key).push(structuredClone(value));
    },
    async lrange(key, start, stop) {
      return structuredClone(list(key).slice(start, stop + 1));
    },
    async ltrim(key, start) {
      lists.set(key, list(key).slice(start));
    },
    async llen(key) {
      return list(key).length;
    },
    async set(key, value, opts = {}) {
      if (opts.nx && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async eval(script, [lock, queue], [token]) {
      if (keys.get(lock) === token) keys.delete(lock);
      return list(queue).length;
    }
  };
}

function hooks(answers = () => ({ ok: true }), extra = {}) {
  const sent = [];
  const waits = [];
  const drops = [];
  return {
    sent,
    waits,
    drops,
    send: async (payload) => {
      sent.push(payload);
      return answers(payload, sent.length);
    },
    canSend: () => true,
    now: () => 0,
    onWait: async (result, job, waiting) => waits.push({ result, job, waiting }),
    onDrop: async (result, job) => drops.push({ result, job }),
    ...extra
  };
}

const visit = (n) => ({ tab: 'Visits', rows: [{ N: n }] });
const update = (tab, generation) => ({ tab, update: { generation, set: { Occasion: 'A birthday' } } });

test('a change is sent, then leaves the queue and frees the lock', async () => {
  const redis = fakeRedis();
  const h = hooks();
  assert.equal(await queueChange(redis, visit(1), h), true);
  assert.deepEqual(h.sent, [{ tab: 'Visits', rows: [{ N: 1 }] }]);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 0);
  assert.equal(redis.keys.has(LOCK_KEY), false);
});

test('appends to the same tab go in one call, in order, updates on their own', () => {
  const jobs = [visit(1), visit(2), { tab: 'Carts', rows: [{ B: 1 }] }, update('Book previews', 'g1'), visit(3)];
  assert.deepEqual(nextCall(jobs, 0), { payload: { tab: 'Visits', rows: [{ N: 1 }, { N: 2 }] }, count: 2 });
  assert.deepEqual(nextCall(jobs, 2), { payload: { tab: 'Carts', rows: [{ B: 1 }] }, count: 1 });
  assert.deepEqual(nextCall(jobs, 3), { payload: { tab: 'Book previews', update: { generation: 'g1', set: { Occasion: 'A birthday' } } }, count: 1 });
});

test('a merged call never passes the sheet\'s row limit', () => {
  const jobs = Array.from({ length: MAX_ROWS + 5 }, (_, i) => visit(i));
  assert.equal(nextCall(jobs, 0).payload.rows.length, MAX_ROWS);
  assert.equal(nextCall(jobs, MAX_ROWS).count, 5);
});

test('while another request writes, a change only joins the queue', async () => {
  const redis = fakeRedis();
  redis.keys.set(LOCK_KEY, 'someone-else');
  const h = hooks();
  await queueChange(redis, visit(1), h);
  assert.equal(h.sent.length, 0);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 1, 'waits for the writer');
});

test('the writer sends everything waiting, oldest first, in as few calls as it can', async () => {
  const redis = fakeRedis();
  for (const job of [visit(1), visit(2), update('Book previews', 'g1'), visit(3)]) await redis.rpush(QUEUE_KEY, job);
  const h = hooks();
  await drainSheet(redis, h);
  assert.deepEqual(h.sent.map((p) => p.rows ? p.rows.map((r) => r.N) : p.update.generation), [[1, 2], 'g1', [3]]);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 0);
});

test('a timeout keeps the change queued for the next writer and reports the backlog', async () => {
  const redis = fakeRedis();
  const h = hooks(() => ({ ok: false, error: 'The operation was aborted due to timeout' }));
  await queueChange(redis, visit(1), h);
  await queueChange(redis, visit(2), h);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 2, 'nothing lost');
  assert.equal(h.waits.at(-1).waiting, 2);
  assert.equal(redis.keys.has(LOCK_KEY), false, 'the next writer can take over');

  const ok = hooks();
  await queueChange(redis, visit(3), ok);
  assert.deepEqual(ok.sent, [{ tab: 'Visits', rows: [{ N: 1 }, { N: 2 }, { N: 3 }] }]);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 0);
});

test('a 5xx or a wrong secret also waits; a change the sheet refuses is dropped', async () => {
  for (const answer of [{ ok: false, status: 500, error: '' }, { ok: false, status: 200, error: 'forbidden' }]) {
    const redis = fakeRedis();
    const h = hooks(() => answer);
    await queueChange(redis, visit(1), h);
    assert.equal(redis.lists.get(QUEUE_KEY).length, 1);
    assert.equal(h.drops.length, 0);
  }
  const redis = fakeRedis();
  const h = hooks((p) => (p.update ? { ok: false, status: 200, error: 'not-found' } : { ok: true }));
  await redis.rpush(QUEUE_KEY, update('Book previews', 'old'));
  await queueChange(redis, visit(1), h);
  assert.equal(h.drops.length, 1);
  assert.equal(h.drops[0].job.update.generation, 'old');
  assert.equal(redis.lists.get(QUEUE_KEY).length, 0, 'a refused change never blocks the rest');
});

test('the writer stops when its function is out of time, leaving the rest queued', async () => {
  const redis = fakeRedis();
  await redis.rpush(QUEUE_KEY, update('Book previews', 'g1'));
  let left = 1;
  const h = hooks(() => ({ ok: true }), { canSend: () => left-- > 0 });
  await queueChange(redis, visit(1), h);
  assert.equal(h.sent.length, 1);
  assert.equal(redis.lists.get(QUEUE_KEY).length, 1);
  assert.equal(h.waits.length, 0, 'running out of time is not a failure');
});

test('a change queued while the writer lets go is still sent', async () => {
  const redis = fakeRedis();
  const h = hooks();
  const release = redis.eval.bind(redis);
  let raced = false;
  redis.eval = async (...args) => {
    if (!raced) {
      raced = true;
      await redis.rpush(QUEUE_KEY, visit(2));
    }
    return release(...args);
  };
  await queueChange(redis, visit(1), h);
  assert.deepEqual(h.sent.map((p) => p.rows[0].N), [1, 2]);
});

test('when Redis is down the caller writes directly', async () => {
  const redis = fakeRedis();
  redis.rpush = async () => { throw new Error('ECONNRESET'); };
  const warn = test.mock.method(console, 'warn', () => {});
  assert.equal(await queueChange(redis, visit(1), hooks()), false);
  assert.equal(warn.mock.calls.length, 1);
  warn.mock.restore();
});
