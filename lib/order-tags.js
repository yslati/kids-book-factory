// Forum tags on each #orders post, so the forum can be filtered by where an
// order is: one stage (New, In progress, Waiting for review, At printer,
// Shipped, Delivered) plus Express and Returning. The tags are made by hand in
// #orders (Edit channel → Tags) with these names; emoji and case don't matter.
// The bot needs Manage Threads in #orders to set them.
//
// The stage is the furthest one any source shows: Shopify (In progress, a
// fulfillment = Shipped, all delivered = Delivered), the order's books
// (lib/book/job.js) and its Gelato order's last status (carrier "Other"
// parcels never reach Delivered in Shopify). Returning marks every order of a
// customer with more than one, the first included.
//
// No polling: an order is retagged when something about it changes: its post
// is made, a book's status message is updated, Gelato's webhook, Shopify's
// fulfillment and cancel webhooks. It is followed from its post until it is
// Delivered, cancelled or FOLLOW_MS old.

import { adminGraphQL } from './shopify.js';
import { getRedis } from './redis.js';
import { GELATO_KEY, ORDER_KEY, bookKey } from './book/job.js';
import { getOrder } from './book/gelato.js';

export const STAGES = ['New', 'In progress', 'Waiting for review', 'At printer', 'Shipped', 'Delivered'];
export const EXPRESS = 'Express';
export const RETURNING = 'Returning';
const DELIVERED = STAGES.length - 1;

// Followed orders by Shopify order id: { at, express, returning }, the tags
// last set on the post ("Shipped,Express"), and the Gelato order's last
// fulfillmentStatus.
const STATE_KEY = 'kbf:ordertags';
const APPLIED_KEY = 'kbf:ordertags:applied';
const GELATO_STATUS_KEY = 'kbf:ordertags:gelato';
const THREAD_KEY = 'kbf:discord:thread:orders:';
const FOLLOW_MS = 60 * 24 * 3600 * 1000;
// Orders per Shopify query, well under its cost limit.
const BATCH = 50;
const MAX_TAGS = 5;
const BOT_API = 'https://discord.com/api/v10';

const norm = (name) => String(name).toLowerCase().replace(/[^a-z ]/g, '').trim();
const MANAGED = new Set([...STAGES, EXPRESS, RETURNING].map(norm));

const BOOK_STAGE = { planning: 1, drawing: 1, failed: 1, images: 2, building: 2, review: 2, approved: 3, submitted: 3 };
const GELATO_STAGE = { shipped: 4, in_transit: 4, delivered: 5 };

// The books' stage: Waiting for review while any book waits for a person,
// else the least advanced book's; 0 without books.
export function booksStage(statuses) {
  const stages = statuses.map((s) => BOOK_STAGE[s] || 1);
  if (!stages.length) return 0;
  return stages.includes(2) ? 2 : Math.min(...stages);
}

// Shopify's stage: Gelato's tracking reaches Shopify once the parcel ships, so
// any fulfillment is Shipped.
export function shopifyStage(order) {
  const fulfillments = (order.fulfillments || []).filter((f) => f.status === 'SUCCESS');
  if (fulfillments.length) {
    const all = order.displayFulfillmentStatus === 'FULFILLED' && fulfillments.every((f) => f.displayStatus === 'DELIVERED');
    return all ? DELIVERED : 4;
  }
  return order.displayFulfillmentStatus === 'IN_PROGRESS' ? 1 : 0;
}

export const gelatoStage = (status) => GELATO_STAGE[status] || 0;

export function tagNames(entry, stage) {
  return [STAGES[stage], entry.express && EXPRESS, entry.returning && RETURNING].filter(Boolean);
}

const isExpress = (line) => Boolean(line) && /express/i.test(String(line.title || '') + ' ' + String(line.code || ''));

function bot(path, init = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return Promise.resolve(null);
  return fetch(BOT_API + path, {
    ...init,
    headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000)
  }).catch((e) => {
    console.warn('[order-tags] Discord bot call failed:', (e && e.message) || e);
    return null;
  });
}

let tagCache = null;

// The #orders forum's tag ids by normalised name, read once per instance;
// {} without the bot or the webhook.
async function forumTags() {
  if (!tagCache) {
    tagCache = (async () => {
      const hook = await fetch(process.env.DISCORD_WEBHOOK_ORDERS, { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const res = await bot('/channels/' + hook.channel_id);
      if (!res || !res.ok) return {};
      const forum = await res.json();
      return Object.fromEntries((forum.available_tags || []).map((t) => [norm(t.name), t.id]));
    })().catch(() => ({}));
    tagCache.then((tags) => { if (!Object.keys(tags).length) tagCache = null; });
  }
  return tagCache;
}

// Sets the post's tags to names, keeping tags added by hand. An archived post
// is opened for the change and archived again. Resolves false when nothing
// could be set (no forum tags, the bot can't, the post is gone).
export async function applyTags(threadId, names, { call = bot, tags = forumTags } = {}) {
  const ids = await tags();
  if (!Object.keys(ids).length) return false;
  const missing = names.filter((n) => !ids[norm(n)]);
  if (missing.length) console.warn('[order-tags] #orders has no tag named ' + missing.join(', '));
  const res = await call('/channels/' + threadId);
  if (!res || !res.ok) return false;
  const thread = await res.json();
  const managed = new Set(Object.entries(ids).filter(([n]) => MANAGED.has(n)).map(([, id]) => id));
  const wanted = names.map((n) => ids[norm(n)]).filter(Boolean);
  const kept = (thread.applied_tags || []).filter((id) => !managed.has(id));
  const applied = [...wanted, ...kept].slice(0, MAX_TAGS);
  const archived = Boolean(thread.thread_metadata && thread.thread_metadata.archived);
  const patch = archived ? { archived: false, applied_tags: applied } : { applied_tags: applied };
  const done = await call('/channels/' + threadId, { method: 'PATCH', body: JSON.stringify(patch) });
  if (!done || !done.ok) {
    console.warn('[order-tags] post ' + threadId + ' not tagged' + (done ? ' (' + done.status + '): ' + (await done.text()).slice(0, 200) : ''));
    return false;
  }
  if (archived) await call('/channels/' + threadId, { method: 'PATCH', body: JSON.stringify({ archived: true }) });
  return true;
}

const parse = (value) => {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (e) { return null; }
};

const gid = (orderId) => 'gid://shopify/Order/' + orderId;

const NEW_ORDER = `
  query OrderTagsNew($id: ID!) {
    order(id: $id) {
      createdAt shippingLine { title code }
      customer { orders(first: 20, sortKey: CREATED_AT) { nodes { legacyResourceId createdAt shippingLine { title code } } } }
    }
  }`;

const entryOf = (o, returning) => JSON.stringify({ at: Date.parse(o.createdAt) || Date.now(), express: isExpress(o.shippingLine), returning });

// Starts following an order once its #orders post exists, and tags it; the
// customer's other orders are followed again as Returning. Never throws.
export async function followOrder(redis, orderId, { query = adminGraphQL, refresh = refreshOrderTags } = {}) {
  try {
    const id = String(orderId);
    const data = await query(NEW_ORDER, { id: gid(id) });
    const o = data && data.order;
    if (!o) return;
    const others = ((o.customer && o.customer.orders.nodes) || []).filter((n) => String(n.legacyResourceId) !== id);
    await redis.hsetnx(STATE_KEY, id, entryOf(o, others.length > 0));
    for (const other of others) {
      const known = parse(await redis.hget(STATE_KEY, String(other.legacyResourceId)));
      if (!known || !known.returning) await redis.hset(STATE_KEY, { [String(other.legacyResourceId)]: entryOf(other, true) });
    }
    await refresh(redis, { ids: [id, ...others.map((n) => String(n.legacyResourceId))] });
  } catch (e) {
    console.error('[order-tags] order ' + orderId + ' not followed:', (e && e.message) || e);
  }
}

// Notes a Gelato order's status (from its webhook) for the Shopify order it
// was made for, and retags that order when it changed.
export async function noteGelatoStatus(redis, gelatoId, { get = getOrder, refresh = refreshOrderTags } = {}) {
  const orderId = await redis.get(GELATO_KEY + gelatoId);
  if (!orderId || !(await redis.hexists(STATE_KEY, String(orderId)))) return;
  const status = String((await get(gelatoId)).fulfillmentStatus || '');
  if (!status || status === (await redis.hget(GELATO_STATUS_KEY, String(orderId)))) return;
  await redis.hset(GELATO_STATUS_KEY, { [String(orderId)]: status });
  await refresh(redis, { ids: [String(orderId)] });
}

const ORDERS = `
  query OrderTags($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Order {
      legacyResourceId cancelledAt displayFulfillmentStatus
      fulfillments(first: 5) { status displayStatus }
    } }
  }`;

async function shopifyOrders(ids, query) {
  const out = {};
  for (let i = 0; i < ids.length; i += BATCH) {
    const data = await query(ORDERS, { ids: ids.slice(i, i + BATCH).map(gid) });
    for (const node of (data && data.nodes) || []) {
      if (node && node.legacyResourceId) out[String(node.legacyResourceId)] = node;
    }
  }
  return out;
}

const mget = async (redis, keys) => (keys.length ? redis.mget(...keys) : []);

// Retags the followed orders (all, or ids) whose tags changed, and stops
// following the delivered, cancelled, deleted and postless ones, and old ones
// after one last check. books: { [book key]: status } newer than Redis (a book
// not saved yet). Resolves { checked, tagged, done }.
export async function refreshOrderTags(redis, { ids = null, books: newer = {}, query = adminGraphQL, apply = applyTags, now = Date.now() } = {}) {
  const [state, applied, gelato] = await Promise.all([redis.hgetall(STATE_KEY), redis.hgetall(APPLIED_KEY), redis.hgetall(GELATO_STATUS_KEY)]);
  const entries = Object.fromEntries(Object.entries(state || {}).map(([id, v]) => [id, parse(v)]).filter(([, v]) => v));
  const targets = [...new Set((ids || Object.keys(entries)).map(String))].filter((id) => entries[id]);
  const done = [];
  let tagged = 0;
  if (!targets.length) return { checked: 0, tagged, done: 0 };
  const [orders, threads, records] = await Promise.all([
    shopifyOrders(targets, query),
    mget(redis, targets.map((id) => THREAD_KEY + id)),
    mget(redis, targets.map((id) => ORDER_KEY + id))
  ]);
  const bookKeys = targets.map((id, i) => ((parse(records[i]) || {}).items || []).map((item) => bookKey(id, item)));
  const books = await mget(redis, bookKeys.flat());
  let at = 0;
  const changed = {};
  for (const [i, id] of targets.entries()) {
    const statuses = bookKeys[i].map((key) => {
      const saved = parse(books[at++]);
      return newer[key] || (saved && saved.status);
    }).filter(Boolean);
    const order = orders[id];
    if (!order || order.cancelledAt || !threads[i]) {
      done.push(id);
      continue;
    }
    const stage = Math.max(shopifyStage(order), booksStage(statuses), gelatoStage((gelato || {})[id]));
    const names = tagNames(entries[id], stage);
    const key = names.join(',');
    let current = String((applied || {})[id] || '');
    if (key !== current && (await apply(String(threads[i]), names))) {
      changed[id] = current = key;
      tagged++;
    }
    if ((stage === DELIVERED && key === current) || now - Number(entries[id].at || 0) > FOLLOW_MS) done.push(id);
  }
  if (Object.keys(changed).length) await redis.hset(APPLIED_KEY, changed);
  if (done.length) await Promise.all([STATE_KEY, APPLIED_KEY, GELATO_STATUS_KEY].map((key) => redis.hdel(key, ...done)));
  return { checked: targets.length, tagged, done: done.length };
}

// Retags one order (with a book's status that may not be saved yet). Never
// throws; does nothing without Redis or for an order that isn't followed.
export async function retagOrder(orderId, { book = null, redis = getRedis(), ...deps } = {}) {
  if (!redis || !orderId) return;
  try {
    const books = book && book.itemId ? { [bookKey(String(orderId), book.itemId)]: book.status } : {};
    await refreshOrderTags(redis, { ids: [String(orderId)], books, ...deps });
  } catch (e) {
    console.warn('[order-tags] order ' + orderId + ' not retagged:', (e && e.message) || e);
  }
}
