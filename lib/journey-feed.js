// The #journeys forum (DISCORD_WEBHOOK_JOURNEYS): one post per visitor who
// made a preview, a custom story, a cart, a checkout, an order or a chat, with
// everything they did in order. The other channels keep their own copies;
// posts there carry a `journey` note (lib/discord.js) and a copy lands here.
//
// The post's first message is the visitor's card: the counts line (shown
// under the title in the forum list) and who they are. It is edited as they
// go. Page views and searches become "👣 Visit" cards, one per visit, edited
// as pages arrive; visits before the post opened are added when it opens.
//
// Title: "Amy, 12 · 🇨🇭 CH · email" (the Visitor ID until they sign in).
// Tags (the forum's own, matched by name): previewed → carted → checkout →
// ordered, plus custom, chat and signed in. Renaming and re-tagging a post
// needs the bot (DISCORD_BOT_TOKEN, Manage Threads); without it posts keep
// the tags and title they started with.
//
// State per visitor in Upstash (kbf:journey:<id>, 90 days): the post and card
// ids, counts, name, tags and the current visit's card.

import {
  clip, code, customerLink, discordConfigured, editDiscordMessage, plain, postToDiscord
} from './discord.js';
import { getRedis } from './redis.js';
import { VISITOR_ID_PATTERN } from './visitor-id.js';

const CHANNEL = 'journeys';
const STATE = 'kbf:journey:';
const WHO = 'kbf:who:';
const KEEP_SECONDS = 90 * 86400;
const VISIT_GAP_MS = 30 * 60 * 1000;
const VISIT_LINES = 15;
// The pixel sometimes reports the same checkout twice.
const REPEAT_MS = 5 * 60 * 1000;
const LOCK_SECONDS = 30;
const BOT_API = 'https://discord.com/api/v10';
const SUMMARY = { key: 'daily-summary', name: '📊 Daily summary' };

export const Kind = {
  photo: 'photo', cover: 'cover', failed: 'failed', rating: 'rating', detail: 'detail', share: 'share',
  custom: 'custom', customCover: 'customCover', cart: 'cart', checkout: 'checkout', order: 'order',
  chat: 'chat', summary: 'summary'
};

// Kinds that open a visitor's post; the rest only go into one that exists.
const OPENS = new Set([Kind.photo, Kind.custom, Kind.cart, Kind.checkout, Kind.order, Kind.chat]);
const COUNTS = {
  [Kind.cover]: 'previews', [Kind.customCover]: 'custom', [Kind.cart]: 'carts',
  [Kind.checkout]: 'checkouts', [Kind.order]: 'orders', [Kind.chat]: 'chats'
};

let redisOverride;
let tagCache = null;
const turns = new Map();

function journeyRedis() {
  return redisOverride !== undefined ? redisOverride : getRedis();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const num = (v) => Number(v) || 0;

// One visitor's updates at a time in this instance, in arrival order.
function inTurn(id, task) {
  const run = (turns.get(id) || Promise.resolve()).then(task, task);
  const tail = run.catch((e) => console.warn('[journey] ' + id + ' not updated:', (e && e.message) || e));
  turns.set(id, tail);
  tail.then(() => { if (turns.get(id) === tail) turns.delete(id); });
  return tail;
}

// "🇨🇭 CH" from a country code or a place line that starts with its flag.
export function countryTag(value) {
  const s = String(value || '');
  if (/^[A-Z]{2}$/.test(s)) return String.fromCodePoint(...[...s].map((c) => 0x1f1a5 + c.charCodeAt(0))) + ' ' + s;
  const flag = (s.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u) || [])[0];
  return flag ? flag + ' ' + [...flag].map((c) => String.fromCharCode(c.codePointAt(0) - 0x1f1e6 + 65)).join('') : '';
}

export function journeyName(id, s, info = {}) {
  return clip([s.child || 'Visitor', countryTag(s.country || String(info.place || '').split('\n')[0]), s.email || id]
    .filter(Boolean).join(' · '), 100);
}

const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);

export function countsLine(s) {
  return [
    '🎨 ' + plural(num(s.previews), 'preview'),
    num(s.custom) > 0 && '✨ ' + num(s.custom) + ' custom',
    '🛒 ' + plural(num(s.carts), 'cart'),
    '💳 ' + plural(num(s.checkouts), 'checkout'),
    '💰 ' + plural(num(s.orders), 'order'),
    num(s.chats) > 0 && '💬 ' + plural(num(s.chats), 'chat')
  ].filter(Boolean).join(' · ');
}

// The furthest step reached, then what else they did.
export function tagNames(s) {
  const stage = num(s.orders) ? 'ordered' : num(s.checkouts) ? 'checkout' : num(s.carts) ? 'carted' : num(s.previews) ? 'previewed' : '';
  return [stage, num(s.custom) > 0 && 'custom', num(s.chats) > 0 && 'chat', s.email && 'signed in'].filter(Boolean);
}

const when = (ms) => (num(ms) ? '<t:' + Math.floor(num(ms) / 1000) + ':f>' : '—');

export function cardMessage(id, s, info = {}) {
  const where = String(info.place || '').split('\n')[0].split(' · ')[0];
  return {
    content: countsLine(s),
    embeds: [{
      color: 0x2b2d31,
      title: clip('🧭 ' + (s.child || 'Visitor') + (s.email ? ' · ' + s.email : ''), 256),
      fields: [
        { name: 'Visitor', value: code(id, 12), inline: true },
        { name: 'Where', value: where || '—', inline: true },
        { name: 'Device', value: clip(info.device || '—', 200), inline: true },
        { name: 'First seen', value: when(info.first), inline: true },
        { name: 'Last seen', value: when(info.last), inline: true },
        info.customer && { name: 'Shopify', value: customerLink(info.customer), inline: true }
      ].filter(Boolean),
      footer: { text: 'Updated as they go · /btk customer ' + id }
    }]
  };
}

// Page views and searches from a visitor's timeline (lib/visitor-log.js,
// newest first), oldest visit first; a gap over 30 minutes starts a new one.
export function visitsOf(steps) {
  const visits = [];
  for (const s of (steps || []).filter((x) => x && (x.kind === 'page' || x.kind === 'search')).reverse()) {
    const cur = visits[visits.length - 1];
    if (!cur || s.at - cur.last > VISIT_GAP_MS) visits.push({ start: s.at, last: s.at, steps: [s] });
    else {
      cur.last = s.at;
      cur.steps.push(s);
    }
  }
  return visits;
}

export function visitEmbed(visit, n) {
  const pages = visit.steps.filter((s) => s.kind === 'page').length;
  const minutes = Math.max(1, Math.round((visit.last - visit.start) / 60000));
  const lines = visit.steps.slice(-VISIT_LINES)
    .map((s) => '<t:' + Math.floor(s.at / 1000) + ':t> ' + (s.kind === 'search' ? '🔎 ' : '') + code(s.text, 120));
  const earlier = visit.steps.length - lines.length;
  return {
    color: 0x5b6ee1,
    title: '👣 Visit ' + n + ' · ' + plural(pages, 'page') + ' · ' + minutes + ' min',
    description: (earlier > 0 ? '…' + earlier + ' earlier\n' : '') + lines.join('\n'),
    timestamp: new Date(visit.start).toISOString()
  };
}

async function emailOf(customer) {
  try {
    const { adminGraphQL } = await import('./shopify.js');
    const data = await adminGraphQL('query($id: ID!) { customer(id: $id) { email } }', { id: 'gid://shopify/Customer/' + customer });
    return String((data && data.customer && data.customer.email) || '').toLowerCase();
  } catch (e) {
    console.warn('[journey] customer email lookup failed:', (e && e.message) || e);
    return '';
  }
}

function bot(path, init = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return Promise.resolve(null);
  return fetch(BOT_API + path, {
    ...init,
    headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000)
  }).catch((e) => {
    console.warn('[journey] Discord bot call failed:', (e && e.message) || e);
    return null;
  });
}

// The forum's tag ids by name, read once per instance; {} without the bot.
async function forumTags() {
  if (!tagCache) {
    tagCache = (async () => {
      const hook = await fetch(process.env.DISCORD_WEBHOOK_JOURNEYS, { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const res = await bot('/channels/' + hook.channel_id);
      if (!res || !res.ok) return {};
      const forum = await res.json();
      return Object.fromEntries((forum.available_tags || []).map((t) => [t.name.toLowerCase(), t.id]));
    })().catch(() => ({}));
    tagCache.then((tags) => { if (!Object.keys(tags).length) tagCache = null; });
  }
  return tagCache;
}

async function tagIds(names) {
  const tags = await forumTags();
  return names.map((n) => tags[n]).filter(Boolean).slice(0, 5);
}

async function visitorFor(redis, journey) {
  if (journey.generation && /^[A-Za-z0-9-]{1,64}$/.test(journey.generation)) {
    const id = await redis.get(WHO + 'gen:' + journey.generation).catch(() => null);
    if (id && VISITOR_ID_PATTERN.test(String(id))) return String(id);
  }
  return VISITOR_ID_PATTERN.test(journey.visitor || '') ? journey.visitor : '';
}

async function save(redis, id, s) {
  const out = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
  await redis.hset(STATE + id, out);
  await redis.expire(STATE + id, KEEP_SECONDS);
}

// Opens the visitor's post: card first, then their visits so far.
async function open(redis, id, s, info) {
  const lock = STATE + id + ':lock';
  if (!(await redis.set(lock, 1, { nx: true, ex: LOCK_SECONDS }))) return false;
  try {
    s.name = journeyName(id, s, info);
    const tags = tagNames(s);
    const created = await postToDiscord(CHANNEL, {
      ...cardMessage(id, s, info), thread: { key: id, name: s.name }, applied_tags: await tagIds(tags)
    }, { wait: true });
    if (!created || !created.channel_id) return false;
    Object.assign(s, { thread: created.channel_id, card: created.id, tags: tags.join(',') });
    const visits = visitsOf(await redis.lrange(WHO + id, 0, 199));
    for (const [i, visit] of visits.entries()) {
      const m = await postToDiscord(CHANNEL, { embeds: [visitEmbed(visit, i + 1)], thread: { key: id, name: s.name } }, { wait: true });
      if (m) Object.assign(s, { visit: m.id, visitStart: visit.start, visits: i + 1 });
    }
    return true;
  } finally {
    await redis.del(lock);
  }
}

async function mirror(redis, id, message, journey, retried = false) {
  const key = STATE + id;
  const [state, info] = await Promise.all([redis.hgetall(key), redis.hgetall(WHO + id + ':info')]);
  const s = { ...(state || {}) };
  const i = info || {};
  const before = { name: s.name || '', tags: s.tags || '', email: s.email || '', child: s.child || '' };

  const counter = COUNTS[journey.kind];
  if (counter) {
    const title = (message.embeds && message.embeds[0] && message.embeds[0].title) || '';
    const [lastTitle, lastAt] = String(s['last:' + journey.kind] || '').split('\n');
    if (lastTitle === title && Date.now() - num(lastAt) < REPEAT_MS) return;
    s[counter] = num(s[counter]) + 1;
    s['last:' + journey.kind] = title + '\n' + Date.now();
  }
  if (journey.child && !s.child) s.child = clip(plain(journey.child), 40);
  if (/^[A-Z]{2}$/.test(journey.country || '') && !s.country) s.country = journey.country;
  if (i.customer && String(i.customer) !== String(s.customer || '')) {
    s.customer = String(i.customer);
    s.email = (await emailOf(s.customer)) || s.email || '';
  }

  const opened = !s.thread;
  if (opened) {
    if (!OPENS.has(journey.kind)) return;
    if (!(await open(redis, id, s, i))) {
      if (retried) return;
      // Another instance may be opening it right now.
      await sleep(3000);
      return mirror(redis, id, message, journey, true);
    }
  }
  const changed = !opened && (Boolean(counter) || before.email !== (s.email || '') || before.child !== (s.child || ''));
  if (changed) s.name = journeyName(id, s, i);

  const sent = await postToDiscord(CHANNEL, { ...message, thread: { key: id, name: s.name || journeyName(id, s, i) } }, { wait: true });
  // Someone deleted the post: the message above made a new one.
  if (sent && sent.channel_id && sent.channel_id !== s.thread) {
    Object.assign(s, { thread: sent.channel_id, card: '', visit: '', visitStart: '', tags: '' });
    before.name = '';
  }

  if (s.card && changed) {
    await editDiscordMessage(CHANNEL, s.card, cardMessage(id, s, i), { threadId: s.thread });
  } else if (!s.card && s.thread) {
    const card = await postToDiscord(CHANNEL, { ...cardMessage(id, s, i), thread: { key: id, name: s.name } }, { wait: true });
    if (card) s.card = card.id;
  }

  const tags = tagNames(s).join(',');
  const patch = {};
  if (before.name && s.name && s.name !== before.name) patch.name = s.name;
  if (s.thread && tags !== (s.tags || '')) patch.applied_tags = await tagIds(tagNames(s));
  if (Object.keys(patch).length) {
    const res = await bot('/channels/' + s.thread, { method: 'PATCH', body: JSON.stringify(patch) });
    if (res && res.ok) s.tags = tags;
    else if (patch.name) s.name = before.name;
  }
  await save(redis, id, s);
}

// Copies a message posted to another channel into the visitor's post.
// journey is { visitor, generation, kind, child, country }; a generation
// points at whoever made it. Never throws.
export async function toJourney(message, journey) {
  try {
    if (!discordConfigured(CHANNEL) || !journey || !journey.kind) return;
    if (journey.kind === Kind.summary) {
      await postToDiscord(CHANNEL, { ...message, thread: SUMMARY });
      return;
    }
    const redis = journeyRedis();
    if (!redis) return;
    const id = await visitorFor(redis, journey);
    if (id) await inTurn(id, () => mirror(redis, id, message, journey));
  } catch (e) {
    console.warn('[journey] copy failed:', (e && e.message) || e);
  }
}

// After a page view or search is on the visitor's timeline: updates the
// current visit's card in their post, or starts one. Nothing without a post.
export async function journeyPage(id) {
  try {
    if (!discordConfigured(CHANNEL) || !VISITOR_ID_PATTERN.test(id || '')) return;
    const redis = journeyRedis();
    if (!redis) return;
    await inTurn(id, async () => {
      const s = await redis.hgetall(STATE + id);
      if (!s || !s.thread) return;
      const visits = visitsOf(await redis.lrange(WHO + id, 0, 199));
      const cur = visits[visits.length - 1];
      if (!cur) return;
      if (s.visit && num(s.visitStart) === cur.start) {
        await editDiscordMessage(CHANNEL, String(s.visit), { embeds: [visitEmbed(cur, num(s.visits) || 1)] }, { threadId: String(s.thread) });
        return;
      }
      const n = num(s.visits) + 1;
      const m = await postToDiscord(CHANNEL, { embeds: [visitEmbed(cur, n)], thread: { key: id, name: s.name || id } }, { wait: true });
      if (m) await redis.hset(STATE + id, { visit: String(m.id), visitStart: String(cur.start), visits: String(n) });
    });
  } catch (e) {
    console.warn('[journey] visit not updated:', (e && e.message) || e);
  }
}

// For tests: the Redis client (null for none) and a fresh tag cache.
export function setJourneyRedis(client) {
  redisOverride = client;
  tagCache = null;
}
