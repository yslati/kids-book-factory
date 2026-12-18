// The book worker and the Gelato webhook answer by outcome, so QStash and
// Gelato deliver again what failed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

process.env.CRON_SECRET = 's3';
process.env.GELATO_API_KEY = 'g';
const { handler: worker } = await import('../lib/cron/book.js');
const { default: gelatoWebhook } = await import('../lib/webhooks/gelato.js');
const { orderStatuses } = await import('../lib/book/gelato.js');
const { Status, runStep, stopBook } = await import('../lib/book/job.js');

const KEY = 'kbf:book:9:01';

function response() {
  return {
    code: 0, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; }
  };
}

async function call(body, headers = {}, deps = {}) {
  const res = response();
  await worker({ method: 'POST', body, headers: { authorization: 'Bearer s3', ...headers } }, res, { redis: {}, ...deps });
  return res;
}

const delivery = (retried) => ({ 'upstash-message-id': 'msg_1', 'upstash-retried': String(retried) });

test('QStash is answered once the step is done, other callers at once', async () => {
  let finish;
  const step = () => new Promise((r) => { finish = r; });
  const pending = call({ key: KEY }, delivery(0), { step });
  const early = await Promise.race([pending, new Promise((r) => setTimeout(r, 20, 'working'))]);
  assert.equal(early, 'working');
  finish('drawing');
  assert.equal((await pending).code, 200);

  assert.equal((await call({ key: KEY }, {}, { step: async () => 'drawing' })).code, 202);
  await assert.rejects(call({ key: KEY }, delivery(0), { step: async () => { throw new Error('redis-down'); } }), /redis-down/);
});

test('a retry that meets the dead step\'s lock comes back once it is free', async () => {
  const step = async () => 'busy';
  assert.equal((await call({ key: KEY }, delivery(0), { step })).code, 200);
  const res = await call({ key: KEY }, delivery(1), { step });
  assert.equal(res.code, 503);
  assert.equal(res.headers['Retry-After'], '310');
});

test('the failure callback stops the book of the step it carries', async () => {
  const stopped = [];
  const stop = async (_r, key) => { stopped.push(key); return 'stopped'; };
  const sourceBody = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  assert.equal((await call({ sourceBody: sourceBody({ key: KEY }) }, {}, { stop })).code, 200);
  assert.deepEqual(stopped, [KEY]);
  assert.equal((await call({ sourceBody: sourceBody({ key: 'other' }) }, {}, { stop })).code, 400);
  assert.equal((await call({ sourceBody: '%%' }, {}, { stop })).code, 400);
  assert.equal((await call({ sourceBody: sourceBody({ key: KEY }) }, {}, { stop: async () => 'busy' })).code, 503);
  assert.equal((await call({ sourceBody: sourceBody({ key: KEY }) }, { authorization: 'Bearer no' }, { stop })).code, 401);
});

function bookRedis(book) {
  const kv = new Map([[KEY, book]]);
  const index = new Set([KEY]);
  return {
    kv, index,
    async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; },
    async set(k, v, o = {}) { if (o.nx && kv.has(k)) return null; kv.set(k, structuredClone(v)); return 'OK'; },
    async del(k) { kv.delete(k); },
    async zrem(_k, m) { return index.delete(m) ? 1 : 0; }
  };
}

test('a stopped book gets its Retry card and runs no further; a finished one is left alone', async () => {
  const cards = [];
  const deps = { card: async (_r, b, o) => cards.push([b.error, o]), progress: async () => {}, now: () => 5, kick: async () => { throw new Error('kicked'); } };
  const redis = bookRedis({ orderId: '9', itemId: '01', status: Status.drawing, history: [] });
  redis.kv.set(KEY + ':lock', 1);
  assert.equal(await stopBook(redis, KEY, deps), 'busy');
  redis.kv.delete(KEY + ':lock');
  assert.equal(await stopBook(redis, KEY, deps), 'stopped');
  const book = redis.kv.get(KEY);
  assert.equal(book.status, Status.failed);
  assert.equal(book.resume, Status.drawing);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0][1], { failed: true });
  assert.equal(redis.index.size, 0);
  assert.equal(redis.kv.has(KEY + ':lock'), false);
  assert.equal(await runStep(redis, KEY, deps), 'idle');
  assert.equal(await stopBook(redis, KEY, deps), 'idle');
  assert.equal(cards.length, 1);
});

test('a stopped redraw is dropped with an error, the book stays at its images', async () => {
  const redis = bookRedis({ orderId: '9', itemId: '01', status: Status.images, history: [], fixes: [{ id: 'a', unit: 'p1' }] });
  assert.equal(await stopBook(redis, KEY, { card: async () => assert.fail('no card'), progress: async () => {} }), 'stopped');
  const book = redis.kv.get(KEY);
  assert.equal(book.status, Status.images);
  assert.deepEqual(book.fixes, []);
  assert.match(book.fixErrors.p1, /stopped/);
});

test('the Gelato webhook answers 500 when the tracking was not copied', async () => {
  const id = '16f1f588-0525-4351-b309-d6a71d5b34ae';
  const post = async (body, sync) => {
    const res = response();
    await gelatoWebhook(Object.assign(Readable.from([Buffer.from(body)]), { method: 'POST' }), res, { redis: {}, sync, note: async () => {} });
    return res.code;
  };
  const seen = [];
  assert.equal(await post(JSON.stringify({ orderId: id }), async (_r, i) => seen.push(i)), 200);
  assert.equal(await post(JSON.stringify({ orderId: id }), async () => { throw new Error('shopify-500'); }), 500);
  assert.equal(await post('not json', async () => assert.fail('no order')), 200);
  assert.deepEqual(seen, [id]);
});

test('order statuses are asked for 100 ids at a time; an order not returned has none', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push([url, init.method, body.ids.length, body.limit]);
    const orders = body.ids.filter((id) => id !== 'o7').map((id) => ({ id, fulfillmentStatus: 'shipped' }));
    return { ok: true, text: async () => JSON.stringify({ orders }) };
  };
  const statuses = await orderStatuses(Array.from({ length: 250 }, (_, i) => 'o' + i), { fetchImpl });
  const url = 'https://order.gelatoapis.com/v4/orders:search';
  assert.deepEqual(sent, [[url, 'POST', 100, 100], [url, 'POST', 100, 100], [url, 'POST', 50, 100]]);
  assert.equal(Object.keys(statuses).length, 249);
  assert.equal(statuses.o7, undefined);
});
