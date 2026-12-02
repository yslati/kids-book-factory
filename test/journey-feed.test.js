// The #journeys forum: one post per visitor, against a stubbed Discord and
// an in-memory Redis.

import test from 'node:test';
import assert from 'node:assert/strict';
import { resetDiscordThrottle, setDiscordOutbox } from '../lib/discord.js';
import {
  Kind, countryTag, countsLine, journeyName, journeyPage, setJourneyRedis, tagNames, toJourney, visitEmbed, visitsOf
} from '../lib/journey-feed.js';

const HOOK = 'https://discord.com/api/webhooks/9/journeys-token';
const ID = 'V-0123abcd';
const MIN = 60000;

function fakeRedis() {
  const keys = new Map();
  const hashes = new Map();
  const lists = new Map();
  return {
    keys, hashes, lists,
    async get(k) { return keys.has(k) ? keys.get(k) : null; },
    async set(k, v, opts = {}) {
      if (opts.nx && keys.has(k)) return null;
      keys.set(k, v);
      return 'OK';
    },
    async del(k) { keys.delete(k); hashes.delete(k); return 1; },
    async expire() { return 1; },
    async hgetall(k) { return hashes.has(k) ? { ...hashes.get(k) } : null; },
    async hset(k, v) { hashes.set(k, { ...(hashes.get(k) || {}), ...v }); return 1; },
    async lrange(k, start, stop) { return (lists.get(k) || []).slice(start, stop + 1); }
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Discord: the webhook, its forum and the bot's endpoints. Each new message
// gets the next id; the first one with a thread_name opens thread-1.
function stubDiscord(t) {
  const original = globalThis.fetch;
  const calls = [];
  let n = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, method: init.method || 'GET', body });
    if (u === HOOK) return json({ channel_id: 'forum-1' });
    if (u.endsWith('/channels/forum-1')) {
      return json({ available_tags: ['previewed', 'carted', 'checkout', 'ordered', 'custom', 'chat', 'signed in'].map((name) => ({ id: 'tag-' + name, name })) });
    }
    if (init.method === 'PATCH') return json({});
    if (u.startsWith(HOOK)) return json({ id: 'msg-' + ++n, channel_id: 'thread-1' });
    return json({}, 404);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function setup(t) {
  const redis = fakeRedis();
  const saved = { hook: process.env.DISCORD_WEBHOOK_JOURNEYS, bot: process.env.DISCORD_BOT_TOKEN };
  process.env.DISCORD_WEBHOOK_JOURNEYS = HOOK;
  process.env.DISCORD_BOT_TOKEN = 'bot-token';
  resetDiscordThrottle();
  setDiscordOutbox(redis);
  setJourneyRedis(redis);
  t.after(() => {
    for (const [k, v] of [['DISCORD_WEBHOOK_JOURNEYS', saved.hook], ['DISCORD_BOT_TOKEN', saved.bot]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetDiscordThrottle();
    setDiscordOutbox(null);
    setJourneyRedis(undefined);
  });
  return redis;
}

const event = (title) => ({ embeds: [{ title, fields: [] }] });
const posts = (calls) => calls.filter((c) => c.method === 'POST');

test('names, counts and tags', () => {
  assert.equal(countryTag('CH'), '🇨🇭 CH');
  assert.equal(countryTag('🇵🇹 Portugal · 11 · Lisbon'), '🇵🇹 PT');
  assert.equal(journeyName(ID, { child: 'Amy, 12', country: 'CH' }), 'Amy, 12 · 🇨🇭 CH · ' + ID);
  assert.equal(journeyName(ID, { child: 'Amy, 12', country: 'CH', email: 'a@b.co' }), 'Amy, 12 · 🇨🇭 CH · a@b.co');
  assert.equal(journeyName(ID, {}, { place: '🇮🇹 Italy · 62 · Rome\nEurope/Rome' }), 'Visitor · 🇮🇹 IT · ' + ID);
  assert.equal(countsLine({ previews: 2, carts: 1 }), '🎨 2 previews · 🛒 1 cart · 💳 0 checkouts · 💰 0 orders');
  assert.equal(countsLine({ previews: 1, custom: 3, chats: 1 }), '🎨 1 preview · ✨ 3 custom · 🛒 0 carts · 💳 0 checkouts · 💰 0 orders · 💬 1 chat');
  assert.deepEqual(tagNames({ previews: 1, carts: 2, checkouts: 1, chats: 1, email: 'a@b.co' }), ['checkout', 'chat', 'signed in']);
  assert.deepEqual(tagNames({}), []);
});

test('visits: a gap over 30 minutes starts a new one', () => {
  const steps = [
    { at: 100 * MIN, kind: 'page', text: '/cart' },
    { at: 99 * MIN, kind: 'rating', text: '5' },
    { at: 98 * MIN, kind: 'search', text: '"dragon" · 3 results' },
    { at: 10 * MIN, kind: 'page', text: '/' },
    { at: 2 * MIN, kind: 'page', text: '/products/a' },
    { at: 0, kind: 'page', text: '/' }
  ];
  const visits = visitsOf(steps);
  assert.equal(visits.length, 2);
  assert.deepEqual(visits[0].steps.map((s) => s.text), ['/', '/products/a', '/']);
  const card = visitEmbed(visits[1], 2);
  assert.equal(card.title, '👣 Visit 2 · 1 page · 2 min');
  assert.match(card.description, /🔎 `"dragon" · 3 results`/);
});

test('a page view or rating alone opens no post', async (t) => {
  setup(t);
  const calls = stubDiscord(t);
  await toJourney(event('😍 Amy'), { visitor: ID, kind: Kind.rating });
  await journeyPage(ID);
  assert.equal(calls.length, 0);
});

test('a cart opens the post: card, earlier visits, then the event', async (t) => {
  const redis = setup(t);
  redis.lists.set('kbf:who:' + ID, [{ at: Date.now() - MIN, kind: 'page', text: '/products/a' }, { at: Date.now() - 2 * MIN, kind: 'page', text: '/' }]);
  const calls = stubDiscord(t);
  await toJourney(event('🛒 Dragon book · $30'), { visitor: ID, kind: Kind.cart, country: 'FR' });

  const sent = posts(calls);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].body.thread_name, 'Visitor · 🇫🇷 FR · ' + ID);
  assert.equal(sent[0].body.content, '🎨 0 previews · 🛒 1 cart · 💳 0 checkouts · 💰 0 orders');
  assert.deepEqual(sent[0].body.applied_tags, ['tag-carted']);
  assert.match(sent[1].body.embeds[0].title, /^👣 Visit 1 · 2 pages/);
  assert.equal(sent[1].url, HOOK + '?wait=true&thread_id=thread-1');
  assert.equal(sent[2].body.embeds[0].title, '🛒 Dragon book · $30');
  const s = redis.hashes.get('kbf:journey:' + ID);
  assert.equal(s.thread, 'thread-1');
  assert.equal(s.card, 'msg-1');
  assert.equal(s.visit, 'msg-2');
  assert.equal(s.carts, '1');
  assert.equal(redis.keys.get('kbf:discord:thread:journeys:' + ID), 'thread-1');
});

test('later steps edit the card and move the tag; a repeated checkout counts once', async (t) => {
  const redis = setup(t);
  const calls = stubDiscord(t);
  await toJourney(event('🛒 Dragon book'), { visitor: ID, kind: Kind.cart });
  calls.length = 0;

  await toJourney(event('💳 Checkout · $30 · 1 item'), { visitor: ID, kind: Kind.checkout });
  const edit = calls.find((c) => c.method === 'PATCH' && c.url.includes('/messages/msg-1'));
  assert.ok(edit, 'the card is edited');
  assert.match(edit.url, /thread_id=thread-1/);
  assert.match(edit.body.content, /💳 1 checkout/);
  const retag = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/channels/thread-1'));
  assert.deepEqual(retag.body.applied_tags, ['tag-checkout']);

  calls.length = 0;
  await toJourney(event('💳 Checkout · $30 · 1 item'), { visitor: ID, kind: Kind.checkout });
  assert.equal(calls.length, 0);
  assert.equal(redis.hashes.get('kbf:journey:' + ID).checkouts, '1');
});

test('a cover finds its maker by generation, names the post and counts the preview', async (t) => {
  const redis = setup(t);
  redis.keys.set('kbf:who:gen:g1', ID);
  const calls = stubDiscord(t);
  await toJourney(event('📸 Amy, 12 · Dragon'), { visitor: 'V-ffffffff', generation: 'g1', kind: Kind.photo, child: 'Amy, 12', country: 'CH' });
  assert.equal(posts(calls)[0].body.thread_name, 'Amy, 12 · 🇨🇭 CH · ' + ID);
  await toJourney(event('🎨 Amy, 12 · Dragon'), { generation: 'g1', kind: Kind.cover });
  assert.equal(redis.hashes.get('kbf:journey:' + ID).previews, '1');
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.body.applied_tags && c.body.applied_tags[0] === 'tag-previewed'));
});

test('page views update the current visit card, and a new visit gets its own', async (t) => {
  const redis = setup(t);
  const now = Date.now();
  const timeline = [{ at: now - MIN, kind: 'page', text: '/' }];
  redis.lists.set('kbf:who:' + ID, timeline);
  const calls = stubDiscord(t);
  await toJourney(event('💬 opened the chat'), { visitor: ID, kind: Kind.chat });
  calls.length = 0;

  timeline.unshift({ at: now, kind: 'page', text: '/cart' });
  await journeyPage(ID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.match(calls[0].url, /\/messages\/msg-2\?thread_id=thread-1$/);
  assert.match(calls[0].body.embeds[0].title, /^👣 Visit 1 · 2 pages/);

  timeline.unshift({ at: now + 40 * MIN, kind: 'page', text: '/' });
  await journeyPage(ID);
  assert.equal(calls[1].method, 'POST');
  assert.match(calls[1].body.embeds[0].title, /^👣 Visit 2 · 1 page/);
  assert.equal(redis.hashes.get('kbf:journey:' + ID).visits, '2');
});

test('summaries go into one post', async (t) => {
  setup(t);
  const calls = stubDiscord(t);
  await toJourney(event('📊 Monday'), { kind: Kind.summary });
  assert.equal(posts(calls)[0].body.thread_name, '📊 Daily summary');
});

test('a post to another channel with a journey note is copied in', async (t) => {
  setup(t);
  process.env.DISCORD_WEBHOOK_EVENTS = 'https://discord.com/api/webhooks/8/events-token';
  t.after(() => { delete process.env.DISCORD_WEBHOOK_EVENTS; });
  const calls = stubDiscord(t);
  const { postToDiscord } = await import('../lib/discord.js');
  await postToDiscord('events', { ...event('🛒 Dragon book'), journey: { visitor: ID, kind: Kind.cart } });
  for (let i = 0; i < 50 && posts(calls).length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  const sent = posts(calls);
  assert.equal(sent[0].url, 'https://discord.com/api/webhooks/8/events-token');
  assert.equal(sent[0].body.journey, undefined);
  assert.ok(sent.some((c) => c.body.thread_name === 'Visitor · ' + ID));
});
