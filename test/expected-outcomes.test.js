// Answers that aren't failures stay out of #logs: a used free fix always, a
// refused photo until a visitor's third in a day.

import test from 'node:test';
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
process.env.DISCORD_WEBHOOK_LOGS = 'https://discord.com/api/webhooks/1/test-token';

const { normaliseClientEvent, reportClientEvent, withReporting } = await import('../lib/report.js');
const { resetDiscordThrottle, setDiscordOutbox } = await import('../lib/discord.js');

function fakeBackends(t) {
  const counters = new Map();
  const posts = [];
  const original = globalThis.fetch;
  const run = ([cmd, key]) => {
    if (cmd === 'incr') {
      counters.set(key, (counters.get(key) || 0) + 1);
      return counters.get(key);
    }
    return 1;
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://upstash.test')) {
      const body = JSON.parse(init.body);
      const result = u.endsWith('/pipeline') ? body.map((c) => ({ result: run(c) })) : { result: run(body) };
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    posts.push(JSON.parse(init.body).embeds[0]);
    return new Response(null, { status: 204 });
  };
  resetDiscordThrottle();
  setDiscordOutbox(null);
  t.after(() => {
    globalThis.fetch = original;
    resetDiscordThrottle();
  });
  return posts;
}

function mockReq(ip) {
  return {
    method: 'POST',
    url: '/api/preview',
    headers: {
      'x-forwarded-for': ip,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      origin: 'https://booktokids.com'
    },
    body: {},
    query: {}
  };
}

function mockRes() {
  return {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; }
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a used free fix is never reported', async (t) => {
  const posts = fakeBackends(t);
  const handler = withReporting(async (req, res) => res.status(409).json({ error: 'fix-used' }));
  await handler(mockReq('198.51.100.1'), mockRes());
  await settle();
  assert.equal(posts.length, 0);
});

test('a refused photo is reported from the third in a day, as a warning', async (t) => {
  const posts = fakeBackends(t);
  const handler = withReporting(async (req, res) => {
    console.error('[preview] failed: Error: face-not-clear');
    res.status(422).json({ error: 'face-not-clear' });
  });
  for (let i = 0; i < 2; i++) await handler(mockReq('198.51.100.2'), mockRes());
  await settle();
  assert.equal(posts.length, 0);

  await handler(mockReq('198.51.100.2'), mockRes());
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, '🟠 422 face-not-clear');
  assert.match(JSON.stringify(posts[0]), /Photo refused 3 times today/);

  // Another visitor starts from zero.
  await handler(mockReq('198.51.100.3'), mockRes());
  await settle();
  assert.equal(posts.length, 1);
});

test('the custom-story page\'s refused-photo report is left to the API; preview-failed always posts', async (t) => {
  const posts = fakeBackends(t);
  const req = mockReq('198.51.100.4');
  reportClientEvent(req, normaliseClientEvent({ code: 'custom-story-face-not-clear', level: 'warn' }));
  await settle();
  assert.equal(posts.length, 0);

  reportClientEvent(req, normaliseClientEvent({ code: 'preview-failed', context: { backend: 'face-not-clear' } }));
  reportClientEvent(req, normaliseClientEvent({ code: 'preview-failed', context: { backend: 'generation-failed' } }));
  await settle();
  assert.equal(posts.length, 2);
});
