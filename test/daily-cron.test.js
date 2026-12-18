// The daily cron's jobs run side by side and fail on their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import cron from '../api/cron/[job].js';
import { runAll } from '../lib/cron/daily.js';

test('a job that fails leaves the others their result, and is logged', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const results = await runAll({
    summary: async () => ({ days: [] }),
    higgsfield: async () => { throw new Error('higgsfield-timeout'); },
    fal: () => { throw new Error('fal-sync'); },
    openai: async () => ({ error: 'openai-not-configured' })
  });
  assert.deepEqual(results, {
    summary: { days: [] },
    higgsfield: { error: 'higgsfield-timeout' },
    fal: { error: 'fal-sync' },
    openai: { error: 'openai-not-configured' }
  });
  assert.equal(errors.length, 3);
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
