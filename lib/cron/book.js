// /api/cron/book: the book worker (lib/book/job.js). Every call needs
// "Authorization: Bearer $CRON_SECRET".
//   POST { key }          runs that book's next step. QStash is answered once
//                          the step is done, so it retries one that died;
//                          any other caller gets 202 at once
//   POST { sourceBody }   QStash's failure callback: every try of that step
//                          died, so its book is stopped with a Retry card
//   POST { order: 1047 }  starts the books of that Shopify order by hand
//   POST { approve: { order, item } } (Shopify order id, item 01…): the
//                          Approve button, for when the bot can't post buttons

import { waitUntil } from '@vercel/functions';
import { cronAuthorized } from '../cron-auth.js';
import { getRedis } from '../redis.js';
import { adminGraphQL } from '../shopify.js';
import { approveBook, runStep, startBooks, stopBook, BOOK_KEY, LOCK_MS } from '../book/job.js';
import { postOrderSheet } from '../order-feed.js';
import { followOrder } from '../order-tags.js';

const ORDER = `
  query BookOrder($q: String!) {
    orders(first: 1, query: $q) { nodes {
      legacyResourceId name note email phone
      customer { legacyResourceId }
      shippingAddress { name firstName lastName company address1 address2 city provinceCode zip countryCodeV2 phone }
      shippingLine { title code }
      lineItems(first: 50) { nodes {
        id title quantity variantTitle product { legacyResourceId }
        customAttributes { key value }
      } }
    } }
  }`;

// A Shopify order by number (BTK-1047, #btk-1047 or 1047) as the orders/create
// webhook payload fields the book job reads; null when there is none.
export async function orderPayload(number, query = adminGraphQL) {
  const n = String(number || '').replace(/^#/, '').trim();
  if (!/^[A-Za-z0-9-]{1,30}$/.test(n)) return null;
  const name = /^\d+$/.test(n) ? '#btk-' + n : '#' + n.toLowerCase();
  const data = await query(ORDER, { q: 'name:' + JSON.stringify(name) });
  const o = data && data.orders && data.orders.nodes && data.orders.nodes[0];
  if (!o) return null;
  const a = o.shippingAddress || {};
  return {
    id: o.legacyResourceId,
    name: o.name,
    note: o.note || '',
    email: o.email || '',
    phone: o.phone || '',
    customer: o.customer ? { id: o.customer.legacyResourceId } : null,
    shipping_address: {
      name: a.name || '', first_name: a.firstName || '', last_name: a.lastName || '', company: a.company || '',
      address1: a.address1 || '', address2: a.address2 || '', city: a.city || '', province_code: a.provinceCode || '',
      zip: a.zip || '', country_code: a.countryCodeV2 || '', phone: a.phone || ''
    },
    shipping_lines: o.shippingLine ? [{ title: o.shippingLine.title || '', code: o.shippingLine.code || '' }] : [],
    line_items: o.lineItems.nodes.map((l) => ({
      // LineItem has no legacyResourceId; its numeric id ends the gid.
      id: String(l.id).split('/').pop(),
      title: l.title,
      quantity: l.quantity,
      variant_title: l.variantTitle || '',
      product_id: l.product ? l.product.legacyResourceId : null,
      properties: (l.customAttributes || []).map((c) => ({ name: c.key, value: c.value }))
    }))
  };
}

// The book of a step QStash gave up on: its callback carries the step's body
// in base64.
function failedKey(sourceBody) {
  try {
    return String(JSON.parse(Buffer.from(sourceBody, 'base64').toString('utf8')).key || '');
  } catch (e) {
    return '';
  }
}

// Has QStash come back once a dead step's lock is free.
function busy(res) {
  res.setHeader('Retry-After', String(LOCK_MS / 1000));
  return res.status(503).json({ error: 'busy' });
}

export async function handler(req, res, { step = runStep, stop = stopBook, redis = getRedis() } = {}) {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  if (!redis) return res.status(503).json({ error: 'storage-not-configured' });

  if (req.method !== 'POST') return res.status(405).json({ error: 'method-not-allowed' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (typeof body.sourceBody === 'string') {
    const key = failedKey(body.sourceBody);
    if (!key.startsWith(BOOK_KEY)) return res.status(400).json({ error: 'bad-request' });
    const result = await stop(redis, key);
    return result === 'busy' ? busy(res) : res.status(200).json({ result });
  }
  if (typeof body.key === 'string' && body.key.startsWith(BOOK_KEY)) {
    if (!req.headers['upstash-message-id']) {
      res.status(202).json({ accepted: true });
      waitUntil(step(redis, body.key).catch((e) => console.error('[book] step ' + body.key + ' failed:', (e && e.stack) || e)));
      return;
    }
    const result = await step(redis, body.key);
    // On a retry the lock may be the dead step's own. On a first delivery
    // another step is on the book, which is enough.
    if (result === 'busy' && Number(req.headers['upstash-retried']) > 0) return busy(res);
    return res.status(200).json({ result });
  }
  if (body.order) {
    const payload = await orderPayload(body.order);
    if (!payload) return res.status(404).json({ error: 'order-not-found' });
    return res.status(200).json({ started: await startBooks(redis, payload) });
  }
  // Posts an order's print sheet to #orders again, e.g. after the webhook failed.
  if (body.sheet) {
    const payload = await orderPayload(body.sheet);
    if (!payload) return res.status(404).json({ error: 'order-not-found' });
    await postOrderSheet(payload);
    await followOrder(redis, payload.id);
    return res.status(200).json({ posted: true });
  }
  if (body.approve && body.approve.order && body.approve.item) {
    return res.status(200).json({ result: await approveBook(redis, String(body.approve.order), String(body.approve.item), 'api') });
  }
  return res.status(400).json({ error: 'bad-request' });
}
