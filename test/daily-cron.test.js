// The daily cron: every job runs and fails on its own, the Shopify ones in turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import cron from '../api/cron/[job].js';
import { JOBS, pickJobs, runAll } from '../lib/cron/daily.js';

const timeless = (results) => Object.fromEntries(Object.entries(results).map(([name, { ms, ...result }]) => {
  assert.ok(ms >= 0);
  return [name, result];
}));

test('a job that fails leaves the others their result, and is logged', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const results = await runAll({
    summary: { run: async () => ({ days: [] }) },
    higgsfield: { run: async () => { throw new Error('higgsfield-timeout'); } },
    fal: { run: () => { throw new Error('fal-sync'); } },
    openai: { run: async () => ({ error: 'openai-not-configured' }) },
    tracking: { shopify: true, run: async () => { throw new Error('shopify-500'); } },
    covers: { shopify: true, run: async () => ({ saved: 0 }) }
  });
  assert.deepEqual(timeless(results), {
    summary: { days: [] },
    higgsfield: { error: 'higgsfield-timeout' },
    fal: { error: 'fal-sync' },
    openai: { error: 'openai-not-configured' },
    tracking: { error: 'shopify-500' },
    covers: { saved: 0 }
  });
  assert.equal(errors.length, 4);
  assert.match(errors.join('\n'), /\[daily\] tracking failed: .*shopify-500/);
});

test('a job that hangs is given up on at its limit, and the Shopify jobs after it still run', async (t) => {
  t.mock.method(console, 'error', () => {});
  const results = await runAll({
    tracking: { shopify: true, run: () => new Promise(() => {}) },
    covers: { shopify: true, run: async () => ({ saved: 1 }) },
    fal: { run: async () => ({ posted: true }) }
  }, {}, { limitMs: 20 });
  assert.deepEqual(timeless(results), { tracking: { error: 'timeout after 0.02 s' }, covers: { saved: 1 }, fal: { posted: true } });
});

test('Shopify jobs take turns while the others run side by side', async () => {
  const running = new Set();
  let together = 0;
  let shopifyTogether = 0;
  const job = (name, shopify) => ({ shopify, run: async ({ force }) => {
    running.add(name);
    together = Math.max(together, running.size);
    shopifyTogether = Math.max(shopifyTogether, [...running].filter((n) => n.startsWith('s')).length);
    await new Promise((r) => setTimeout(r, 15));
    running.delete(name);
    return { force };
  } });
  const results = await runAll({ a: job('a'), b: job('b'), s1: job('s1', true), s2: job('s2', true), s3: job('s3', true) }, { force: true });
  assert.equal(shopifyTogether, 1);
  assert.equal(together, 3);
  assert.ok(Object.values(results).every((r) => r.force === true));
});

test('?only= picks jobs by name and refuses an unknown one', () => {
  assert.equal(pickJobs(undefined), JOBS);
  assert.equal(pickJobs(''), JOBS);
  assert.deepEqual(Object.keys(pickJobs('covers, tracking')), ['covers', 'tracking']);
  assert.equal(pickJobs('covers,nope'), null);
  assert.equal(pickJobs('constructor'), null);
});

test('every daily job has its section in docs/daily-cron.md', () => {
  const docs = readFileSync(new URL('../docs/daily-cron.md', import.meta.url), 'utf8');
  const sections = [...docs.matchAll(/^### `([^`]+)`$/gm)].map((m) => m[1]);
  assert.deepEqual(sections.sort(), Object.keys(JOBS).sort());
});

test('every cron in vercel.json has a job behind it', async () => {
  const { crons } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const { path } of crons) {
    let status = 200;
    const res = { headersSent: false, setHeader() {}, status(s) { status = s; return this; }, json() { return this; }, send() { return this; } };
    await cron({ method: 'GET', url: path, headers: {}, query: { job: path.split('/').pop() } }, res);
    assert.notEqual(status, 404, path);
  }
});
