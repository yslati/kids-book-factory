// Discord toolkit shared by the channel feeds (lib/report.js posts to #logs,
// lib/preview-feed.js to #previews): posting to a channel's incoming webhook,
// and the pieces their embeds are built from.
//
// Each channel has its own webhook in DISCORD_WEBHOOK_<CHANNEL>, e.g.
// DISCORD_WEBHOOK_LOGS. A channel whose variable is unset is off, so a new
// channel needs only its variable and a feed that posts to it.
//
// Anything a visitor can influence is shown in code spans or blocks, so it
// can't render as a link or formatting, and mentions are always disabled.
// redact() strips object keys and URL parameters that can carry a child's
// name.
//
// postToDiscord() never throws. It follows Discord's rate limit as each
// response reports it (X-RateLimit-* headers, retry_after on a 429) instead of
// a fixed number, as Discord asks. Each channel's posts go out one at a time,
// in order, so a burst queues for the webhook's window instead of colliding.
//
// Nothing is lost when Discord can't take a post in time (an outage, a burst
// longer than the function, a deleted webhook): it is saved in Upstash and
// sent after the channel's next successful post, oldest first, with its
// original timestamp. Only a post Discord rejects outright (an invalid embed)
// is discarded, with a warning.
//
// Forum channels: a message with thread: { key, name } goes into the forum
// post for that key (one per customer, say), creating it with that name the
// first time. Post ids are kept in Upstash per channel and key; one that was
// deleted is made again.

import UAParser from 'ua-parser-js';
import { isbot, isbotMatch } from 'isbot';
import { getDeadline, waitUntil } from '@vercel/functions';
import { visitorId, visitorKey } from './visitor-id.js';

// Discord often accepts a post at once but answers it many seconds later, so
// after this long the channel is checked before the post is sent again.
const TIMEOUT_MS = 8000;
// How long that check may take.
const CHECK_TIMEOUT_MS = 3000;
const BOT_API = 'https://discord.com/api/v10';
const DISCORD_EPOCH = 1420070400000;
// Never retry a 429 faster than this, whatever Discord's retry_after says.
const MIN_RETRY_MS = 250;
// How long a post may wait for room when no Vercel deadline is known (local runs).
const FALLBACK_WAIT_MS = 5000 + TIMEOUT_MS;
// Saved posts: one Redis list per channel, kept 30 days after the last
// addition (like the photos) and capped so Redis can't fill up.
const OUTBOX_KEY = 'kbf:discord:outbox:';
const OUTBOX_DAYS = 30;
const OUTBOX_MAX = 10000;
// Saved posts sent after each successful one, so a backlog shrinks steadily
// without holding up new posts for long.
const OUTBOX_BATCH = 25;
// Forum post ids by channel and key, kept 90 days after their last use.
const THREAD_KEY = 'kbf:discord:thread:';
const THREAD_DAYS = 90;
const MAX_THREAD_NAME = 100;
// Discord's codes for a forum post that is gone: unknown channel, and a
// thread_id that isn't in this webhook's channel.
const GONE_THREAD = new Set([10003, 220002]);
// "Webhooks can only create threads in forum channels": the webhook is a
// text channel's, so the post goes there as a plain message.
const NOT_A_FORUM = 220003;

// Discord's embed limits. Descriptions stay well under their 4096 so the
// fields still fit in the 6000-character total.
const MAX_TITLE = 256;
const MAX_AUTHOR = 256;
export const MAX_DESCRIPTION = 3500;
const MAX_FIELDS = 25;
export const MAX_FIELD_VALUE = 1024;
const MAX_FOOTER = 2048;
const MAX_TOTAL = 6000;

export const COLORS = { error: 0xed4245, warn: 0xf0b232, info: 0x5865f2, success: 0x57f287 };

// Per channel: the queue of posts, Discord's window for its webhook from the
// last response ({ remaining, resetAt }), posts dropped since the last one
// went out, and webhooks Discord no longer accepts (it asks clients to stop
// using those).
const queues = new Map();
const windows = new Map();
const dropped = new Map();
const rejected = new Set();
const webhookRecords = new Map();
// Channels whose saved posts this instance has looked for, and those it knows
// have some.
const outboxChecked = new Set();
const outboxPending = new Set();
let outboxClient;

function webhookUrl(channel) {
  return process.env['DISCORD_WEBHOOK_' + channel.toUpperCase()] || '';
}

export function discordConfigured(channel) {
  return Boolean(webhookUrl(channel));
}

// The webhook's own record ({ guild_id, channel_id }), read once per instance;
// {} when it can't be read.
async function webhookRecord(channel, signal = AbortSignal.timeout(TIMEOUT_MS)) {
  if (webhookRecords.has(channel)) return webhookRecords.get(channel);
  try {
    const res = await fetch(webhookUrl(channel), { signal });
    if (!res.ok) return {};
    const { guild_id, channel_id } = await res.json();
    webhookRecords.set(channel, { guild_id, channel_id });
    return webhookRecords.get(channel);
  } catch (e) {
    return {};
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Records the window Discord reported for the channel's webhook.
function learnWindow(channel, res) {
  const header = (name) => {
    const value = res.headers.get(name);
    return value === null ? NaN : Number(value);
  };
  const remaining = header('x-ratelimit-remaining');
  const resetAfter = header('x-ratelimit-reset-after');
  if (Number.isFinite(remaining) && Number.isFinite(resetAfter)) {
    windows.set(channel, { remaining, resetAt: Date.now() + resetAfter * 1000 });
  }
}

// Waits until the channel's window has room. false when it reopens only after
// `giveUpAt`.
async function waitForRoom(channel, giveUpAt) {
  const w = windows.get(channel);
  if (!w || w.remaining > 0 || Date.now() >= w.resetAt) return true;
  if (w.resetAt > giveUpAt) return false;
  await sleep(w.resetAt - Date.now());
  return true;
}

export function clip(text, max) {
  const s = String(text);
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// A backtick would close the span early; U+02CB looks the same.
function noTicks(text) {
  return String(text).replace(/`/g, 'ˋ');
}

export function code(text, max = 200) {
  const s = noTicks(String(text == null ? '' : text).replace(/\s+/g, ' ').trim());
  return s ? '`' + clip(s, max) + '`' : '—';
}

export function codeBlock(text, max) {
  return '```\n' + clip(noTicks(text), max - 8) + '\n```';
}

// Visitor text for a title, where code spans don't render: markdown and
// mention characters removed. Parentheses stay; without brackets they can't
// make a link.
export function plain(text) {
  return String(text == null ? '' : text).replace(/[*_~`|>#@<[\]\\]/g, '').replace(/\s+/g, ' ').trim();
}

// Photo and cover keys carry the child's name and age (lib/object-names.js),
// and some URL parameters carry a name or a token.
const REDACTIONS = [
  [/\b(photos|previews)\/[^\s"'`<>()[\]?#]+/g, '$1/…'],
  [/([?&](?:[a-z_]*token|name|b)=)[^&\s#"'`]*/gi, '$1…']
];

export function redact(text) {
  return REDACTIONS.reduce((s, [pattern, to]) => s.replace(pattern, to), String(text == null ? '' : text));
}

// Stack frames as lib/higgsfield.js:124:9 or assets/kb-start-personalising.js:940:27.
export function shortPaths(text) {
  return String(text)
    .split('file://' + process.cwd() + '/').join('')
    .split(process.cwd() + '/').join('')
    .replace(/https?:\/\/[^\s/]+\/cdn\/shop\/t\/\d+\//g, '')
    .replace(/\?v=\d+/g, '');
}

function header(req, name) {
  const value = req.headers && req.headers[name];
  return String((Array.isArray(value) ? value[0] : value) || '');
}

// The storefront's Shopify visitor id, sent as `visitor` in the body
// (lib/visitor-id.js). Functions that read the raw body (bodyParser off)
// have no req.body, so they never get here.
export function sentVisitor(req) {
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body);
    return body && typeof body === 'object' && !Buffer.isBuffer(body) ? visitorKey(body.visitor) : '';
  } catch (e) {
    return '';
  }
}

// Who sent a request. Vercel sets these headers and overwrites any the client
// sends.
export function visitorOf(req) {
  let city = header(req, 'x-vercel-ip-city');
  try { city = decodeURIComponent(city); } catch (e) { /* keep it as sent */ }
  // The rate limiter's key too (lib/ratelimit.js clientIp); not imported, to
  // keep Upstash out of functions that don't use it.
  const ip = header(req, 'x-forwarded-for').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
  const userAgent = header(req, 'user-agent');
  return {
    id: visitorId({ key: sentVisitor(req), ip, userAgent }),
    // Shopify's visitor id itself, for the Clarity link (lib/visitor-log.js).
    key: sentVisitor(req),
    ip,
    country: header(req, 'x-vercel-ip-country'),
    region: header(req, 'x-vercel-ip-country-region'),
    city,
    timezone: header(req, 'x-vercel-ip-timezone'),
    language: header(req, 'accept-language').split(',')[0].trim(),
    userAgent,
    origin: header(req, 'origin'),
    requestId: header(req, 'x-vercel-id')
  };
}

function flag(country) {
  return String.fromCodePoint(...[...country].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

let regionNames = null;
export function countryName(country) {
  try {
    regionNames = regionNames || new Intl.DisplayNames(['en'], { type: 'region' });
    return regionNames.of(country) || country;
  } catch (e) {
    return country;
  }
}

// "🇫🇷 France", or the code as given when it isn't one.
export function countryLabel(country) {
  return /^[A-Z]{2}$/.test(country) ? flag(country) + ' ' + countryName(country) : code(country, 10);
}

// "🇫🇷 France · IDF · Paris" with the IP's time zone below it, then the
// Visitor ID to copy into /btk customer.
export function place(v) {
  const id = v.id ? '\n' + code(v.id, 12) : '';
  if (!/^[A-Z]{2}$/.test(v.country)) return 'unknown' + id;
  const parts = [countryLabel(v.country)];
  if (/^[A-Z0-9]{1,3}$/.test(v.region)) parts.push(v.region);
  if (v.city) parts.push(/^[\p{L}\p{M}\p{N} .'’-]{1,60}$/u.test(v.city) ? v.city : code(v.city, 60));
  const zone = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(v.timezone) ? '\n' + v.timezone : '';
  return parts.join(' · ') + zone + id;
}

// Device label from maintained detection data: isbot for crawlers and
// scripts, ua-parser-js (v1, MIT; v2 is AGPL) for browsers, in-app browsers
// and phone models. Desktop browsers report frozen OS versions (Mac OS 10.15,
// Windows NT 10.0) and Chrome reports "Android 10; K" for every phone, so OS
// versions are shown only where they are real. The raw user agent is shown
// beside it.
export function deviceSummary(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return 'unknown';
  if (isbot(ua)) return '🤖 ' + (isbotMatch(ua) || 'bot');

  const { browser, os, device } = new UAParser(ua).getResult();
  const frozen = device.model === 'K';
  const mobile = device.type === 'mobile' || device.type === 'tablet';
  return [
    mobile && !frozen && device.model,
    [os.name, (os.name === 'iOS' || os.name === 'Android') && !frozen && os.version].filter(Boolean).join(' '),
    [browser.name, browser.major].filter(Boolean).join(' ')
  ].filter(Boolean).join(' · ') || 'unknown';
}

export function field(name, value, inline = true) {
  return { name, value: clip(value, MAX_FIELD_VALUE), inline };
}

// [visitor, ip, device, origin, userAgent]; origin and userAgent are false
// when the request had none.
// The customer's page in the Shopify admin, or '' without SHOPIFY_SHOP.
export function customerAdminUrl(customerId) {
  const store = (String(process.env.SHOPIFY_SHOP || '').match(/^([\w-]+)\.myshopify\.com$/) || [])[1];
  return store && /^\d{1,20}$/.test(String(customerId || '')) ? 'https://admin.shopify.com/store/' + store + '/customers/' + customerId : '';
}

// The order's page in the Shopify admin, or '' without SHOPIFY_SHOP.
export function orderAdminUrl(orderId) {
  const store = (String(process.env.SHOPIFY_SHOP || '').match(/^([\w-]+)\.myshopify\.com$/) || [])[1];
  return store && /^\d{1,20}$/.test(String(orderId || '')) ? 'https://admin.shopify.com/store/' + store + '/orders/' + orderId : '';
}

// A Shopify customer id linked to their admin page, for a card field.
export function customerLink(customerId) {
  const url = customerAdminUrl(customerId);
  return url ? '[' + customerId + '](' + url + ')' : String(customerId);
}

export function visitorFields(v) {
  return [
    field('Visitor', place(v)),
    field('IP', code(v.ip, 64)),
    field('Device', deviceSummary(v.userAgent) + (v.language ? '\n' + code(v.language, 35) : '')),
    Boolean(v.origin) && field('Origin', code(v.origin, 120)),
    Boolean(v.userAgent) && field('User agent', code(v.userAgent, 300), false)
  ];
}

export function footer(requestId) {
  const commit = (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7);
  return { text: [process.env.VERCEL_ENV, process.env.VERCEL_REGION, commit, requestId].filter(Boolean).join(' · ') };
}

// Marks posts from preview and development deployments.
export function envTag() {
  const env = process.env.VERCEL_ENV;
  return env && env !== 'production' ? ' (' + env + ')' : '';
}

export function seconds(ms) {
  return (ms / 1000).toFixed(1) + ' s';
}

const ORDINAL_SUFFIX = { one: 'st', two: 'nd', few: 'rd', other: 'th' };
const ordinalRules = new Intl.PluralRules('en', { type: 'ordinal' });

// 1st, 2nd, 3rd, 11th, 22nd
export function ordinal(n) {
  return n + ORDINAL_SUFFIX[ordinalRules.select(n)];
}

// Enforces Discord's limits, trimming the description last.
export function finish(embed) {
  const out = { ...embed, fields: (embed.fields || []).filter(Boolean).slice(0, MAX_FIELDS) };
  if (out.title) out.title = clip(out.title, MAX_TITLE);
  if (out.author) out.author = { name: clip(out.author.name, MAX_AUTHOR) };
  if (out.footer && out.footer.text) out.footer = { text: clip(out.footer.text, MAX_FOOTER) };
  else delete out.footer;
  if (!out.description) delete out.description;

  const size = (e) => [e.title || '', e.description || '', e.author ? e.author.name : '', e.footer ? e.footer.text : '']
    .concat(e.fields.map((f) => f.name + f.value))
    .reduce((n, s) => n + s.length, 0);
  const over = size(out) - MAX_TOTAL;
  if (over > 0 && out.description) {
    // Descriptions that can grow are code blocks: re-wrap a shorter excerpt.
    const room = out.description.length - over - 1;
    if (room > 16) out.description = codeBlock(out.description.slice(4, -4), room);
    else delete out.description;
  }
  while (size(out) > MAX_TOTAL && out.fields.length) out.fields.pop();
  return out;
}

// Posts { embeds } to a channel, after the channel's earlier posts; with
// thread: { key, name }, into that forum post. With `wait`, resolves to the
// created message (a follow-up links to it by id); otherwise to true. Resolves to null when the channel is off or the post
// couldn't go out now (then it is saved and sent later).
//
// With journey: { visitor, generation, kind, child, country }, a copy also goes
// into that visitor's #journeys post (lib/journey-feed.js).
export function postToDiscord(channel, msg, { wait = false } = {}) {
  const { journey, ...message } = msg;
  if (journey) {
    waitUntil(import('./journey-feed.js')
      .then((m) => m.toJourney(message, journey))
      .catch((e) => console.warn('[discord] journey copy failed:', (e && e.message) || e)));
  }
  const url = webhookUrl(channel);
  if (!url) return Promise.resolve(null);

  // Read now, inside the request: the time left to wait and still send.
  const deadline = getDeadline();
  const giveUpAt = (deadline ? deadline.getTime() : Date.now() + FALLBACK_WAIT_MS) - TIMEOUT_MS;

  const send = () => sendInTurn(channel, url, message, wait, giveUpAt);
  const result = (queues.get(channel) || Promise.resolve()).then(send, send);
  queues.set(channel, result);
  return result;
}

// The first message the channel's webhook posted since `since`, read by the bot
// (View Channel and Read Message History), or null when there is none or it
// can't tell. Bots don't see embeds, so it goes by webhook and time: a post
// another instance made in those seconds counts too.
async function findPosted(channel, url, since, threadId) {
  const token = process.env.DISCORD_BOT_TOKEN;
  const webhookId = (new URL(url).pathname.match(/\/webhooks\/(\d+)\//) || [])[1];
  if (!token || !webhookId) return null;
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  try {
    const channelId = threadId || (await webhookRecord(channel, signal)).channel_id;
    if (!channelId) return null;
    const after = BigInt(since - DISCORD_EPOCH) << 22n;
    const res = await fetch(BOT_API + '/channels/' + channelId + '/messages?limit=100&after=' + after, {
      headers: { Authorization: 'Bot ' + token },
      signal
    });
    if (!res.ok) return null;
    // Newest first.
    return (await res.json()).filter((m) => m.webhook_id === webhookId).pop() || null;
  } catch (e) {
    return null;
  }
}

// Sends one message once the channel's window has room. { ok, value } on
// success; otherwise { ok: false, retry }, where retry says whether it can
// go out later or Discord rejected the message itself.
// place is { threadId } or { threadName } for a forum post, else {}. A gone
// forum post gives { ok: false, gone: true }, a channel that is no forum
// { ok: false, notForum: true }.
async function deliver(channel, url, message, wait, giveUpAt, place = {}) {
  let timeouts = 0;
  let firstSentAt = 0;
  const { thread, ...body } = message;
  if (place.threadName) body.thread_name = place.threadName;
  while (Date.now() < giveUpAt && (await waitForRoom(channel, giveUpAt))) {
    let res;
    firstSentAt = firstSentAt || Date.now();
    try {
      const target = new URL(url);
      if (wait) target.searchParams.set('wait', 'true');
      if (place.threadId) target.searchParams.set('thread_id', place.threadId);
      res = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (err) {
      if (err && err.name === 'TimeoutError') {
        // Not with too little time left to save the post after it. A new forum
        // post is a channel of its own, so it can't be looked up.
        const canCheck = !place.threadName && Date.now() + CHECK_TIMEOUT_MS < giveUpAt + TIMEOUT_MS;
        const posted = canCheck && await findPosted(channel, url, firstSentAt, place.threadId);
        if (posted) {
          console.log('[discord] ' + channel + ' answered late: the post is in the channel, not sent again');
          return { ok: true, value: wait ? posted : true };
        }
        if (++timeouts < 2) continue;
      }
      console.warn('[discord] ' + channel + ' post failed:', (err && err.message) || err);
      return { ok: false, retry: true };
    }
    learnWindow(channel, res);

    if (res.status === 429) {
      const json = await res.json().catch(() => ({}));
      const pause = Number(json.retry_after) || Number(res.headers.get('retry-after')) || 1;
      windows.set(channel, { remaining: 0, resetAt: Date.now() + Math.max(pause * 1000, MIN_RETRY_MS) });
      continue;
    }
    if ((place.threadId || place.threadName) && (res.status === 400 || res.status === 404)) {
      const json = await res.clone().json().catch(() => ({}));
      if (place.threadId && GONE_THREAD.has(Number(json.code))) return { ok: false, gone: true };
      if (Number(json.code) === NOT_A_FORUM) return { ok: false, notForum: true };
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      rejected.add(channel);
      console.warn('[discord] ' + channel + ' webhook rejected (HTTP ' + res.status + '): posts are saved until a deploy with a working webhook');
      return { ok: false, retry: true };
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.warn('[discord] ' + channel + ' post failed: HTTP ' + res.status, detail.slice(0, 300));
      return { ok: false, retry: res.status >= 500 };
    }
    return { ok: true, value: wait ? await res.json() : true };
  }
  return { ok: false, retry: true };
}

function withFooterNote(message, note) {
  if (!message.embeds || !message.embeds.length) return message;
  const [first, ...rest] = message.embeds;
  return { ...message, embeds: [{ ...first, footer: { text: clip(first.footer ? first.footer.text + ' · ' + note : note, MAX_FOOTER) } }, ...rest] };
}

function threadKey(channel, thread) {
  return THREAD_KEY + channel + ':' + String(thread.key).slice(0, 200);
}

// Sends one message, into its forum post when it names one: the stored post,
// or a new one (the response then carries its id), again new when the stored
// one is gone.
async function deliverPlaced(channel, url, message, wait, giveUpAt) {
  const thread = message.thread;
  if (!thread || !thread.key) return deliver(channel, url, message, wait, giveUpAt);
  const redis = await outboxRedis();
  const key = threadKey(channel, thread);
  let threadId = '';
  try {
    threadId = redis ? String((await redis.get(key)) || '') : '';
  } catch (err) {
    console.warn('[discord] ' + channel + ' forum post id not read:', (err && err.message) || err);
  }
  if (threadId) {
    const outcome = await deliver(channel, url, message, wait, giveUpAt, { threadId });
    if (!outcome.gone) {
      if (outcome.ok && redis) await redis.expire(key, THREAD_DAYS * 86400).catch(() => {});
      return outcome;
    }
    if (redis) await redis.del(key).catch(() => {});
  }
  const threadName = clip(String(thread.name || thread.key), MAX_THREAD_NAME);
  const outcome = await deliver(channel, url, message, true, giveUpAt, { threadName });
  if (outcome.notForum) return deliver(channel, url, message, wait, giveUpAt);
  if (!outcome.ok) return outcome;
  const created = outcome.value || {};
  if (redis && created.channel_id) {
    await redis.set(key, String(created.channel_id), { ex: THREAD_DAYS * 86400 }).catch((err) => console.warn('[discord] ' + channel + ' forum post id not saved:', (err && err.message) || err));
  }
  return { ok: true, value: wait ? created : true };
}

async function sendInTurn(channel, url, message, wait, giveUpAt) {
  const lost = dropped.get(channel) || 0;
  const outcome = rejected.has(channel)
    ? { ok: false, retry: true }
    : await deliverPlaced(channel, url, lost ? withFooterNote(message, lost + ' earlier lost') : message, wait, giveUpAt);

  if (outcome.ok) {
    if (lost) dropped.set(channel, 0);
    await sendSaved(channel, url, giveUpAt);
    return outcome.value;
  }
  if (outcome.retry) await saveForLater(channel, message);
  return null;
}

async function outboxRedis() {
  if (outboxClient !== undefined) return outboxClient;
  const { getRedis } = await import('./redis.js');
  return getRedis();
}

function markLost(channel, why) {
  dropped.set(channel, (dropped.get(channel) || 0) + 1);
  console.warn('[discord] ' + channel + ' post lost: ' + why);
}

async function saveForLater(channel, message) {
  const redis = await outboxRedis();
  if (!redis) return markLost(channel, 'Discord could not take it and Upstash is not configured to save it');
  const key = OUTBOX_KEY + channel;
  try {
    await redis.pipeline().rpush(key, message).ltrim(key, -OUTBOX_MAX, -1).expire(key, OUTBOX_DAYS * 86400).exec();
    outboxPending.add(channel);
    console.warn('[discord] ' + channel + ' post saved: it goes out after the next successful post');
  } catch (err) {
    markLost(channel, 'saving it failed: ' + ((err && err.message) || err));
  }
}

// Sends saved posts, oldest first, while Discord takes them and time allows.
// One instance at a time per channel, so none goes out twice.
async function sendSaved(channel, url, giveUpAt) {
  if (outboxChecked.has(channel) && !outboxPending.has(channel)) return;
  outboxChecked.add(channel);
  const redis = await outboxRedis();
  if (!redis) return;
  const key = OUTBOX_KEY + channel;
  const lock = key + ':lock';
  try {
    if (!(await redis.lrange(key, 0, 0)).length) {
      outboxPending.delete(channel);
      return;
    }
    outboxPending.add(channel);
    if (!(await redis.set(lock, 1, { nx: true, px: Math.max(1000, giveUpAt - Date.now() + TIMEOUT_MS) }))) return;
    try {
      for (let i = 0; i < OUTBOX_BATCH; i++) {
        const [saved] = await redis.lrange(key, 0, 0);
        if (!saved) {
          outboxPending.delete(channel);
          return;
        }
        const outcome = await deliverPlaced(channel, url, withFooterNote(saved, 'sent late'), false, giveUpAt);
        if (!outcome.ok && outcome.retry) return;
        await redis.lpop(key);
        if (!outcome.ok) console.warn('[discord] ' + channel + ' saved post discarded: Discord rejected it');
      }
    } finally {
      await redis.del(lock);
    }
  } catch (err) {
    console.warn('[discord] ' + channel + ' saved posts not sent:', (err && err.message) || err);
  }
}

// Replaces a message the channel's webhook posted; threadId when it is in a
// forum post. Not saved for later: the next edit brings it up to date.
// Resolves true when Discord took it; never throws.
export async function editDiscordMessage(channel, messageId, message, { threadId = '' } = {}) {
  const url = webhookUrl(channel);
  if (!url || !messageId) return false;
  const target = new URL(url.replace(/\/+$/, '') + '/messages/' + messageId);
  if (threadId) target.searchParams.set('thread_id', threadId);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(target, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...message, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      if (res.status === 429) {
        const json = await res.json().catch(() => ({}));
        await sleep(Math.max((Number(json.retry_after) || 1) * 1000, MIN_RETRY_MS));
        continue;
      }
      if (!res.ok) console.warn('[discord] ' + channel + ' edit failed: HTTP ' + res.status, (await res.text().catch(() => '')).slice(0, 300));
      return res.ok;
    } catch (err) {
      console.warn('[discord] ' + channel + ' edit failed:', (err && err.message) || err);
      return false;
    }
  }
  return false;
}

// A link to a message the channel's webhook posted. Messages don't carry
// their server's id, so it comes from the webhook's own record, read once per
// instance. '' when unknown.
export async function messageLink(channel, message) {
  if (!message || !message.id || !message.channel_id) return '';
  const guild = message.guild_id || (await webhookRecord(channel)).guild_id;
  return guild ? 'https://discord.com/channels/' + guild + '/' + message.channel_id + '/' + message.id : '';
}

// For tests: forget queues, rate limits, rejected webhooks, saved-post state
// and cached webhook records.
export function resetDiscordThrottle() {
  queues.clear();
  windows.clear();
  dropped.clear();
  rejected.clear();
  webhookRecords.clear();
  outboxChecked.clear();
  outboxPending.clear();
}

// For tests: the Redis client that holds saved posts (null for none).
export function setDiscordOutbox(client) {
  outboxClient = client;
}
