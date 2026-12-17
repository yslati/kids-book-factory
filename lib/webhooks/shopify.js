// POST /shopify-webhook (api/webhook/[source].js)
// Shopify's "Order creation" store webhook (Settings → Notifications →
// Webhooks, JSON): every order, whatever the buyer's browser blocked or
// consented to. Posts it to #events, adds it to the Orders tab (with the
// buyer's name and email, which #events never gets) and counts it in the
// daily totals, once per order (lib/shopify-order.js). Its print sheet goes
// to #orders (lib/order-feed.js), where its post is tagged (lib/order-tags.js),
// and its covers are copied to orders/ in R2 (lib/ordered-covers.js). With
// the theme's book automation setting on, its books are made (lib/book/job.js).
//
// Signed with SHOPIFY_WEBHOOK_SECRET over the raw body → 401 when the
// signature doesn't match, else 200 before any posting, which Shopify needs
// within 5 s. Test orders and repeat deliveries are left out.
//
// The factory app's own webhooks (signed with its client secret, registered
// by scripts/shopify-webhooks.mjs) come here too: a product or the published
// theme changed, so the 2nd hardcover discounts are brought in step
// (lib/hardcover-offer.js); an order fulfilled, its parcel moving or the
// order cancelled, so its #orders post is retagged (lib/order-tags.js).

import { waitUntil } from '@vercel/functions';
import { allowedHosts } from '../cors.js';
import { getRedis } from '../redis.js';
import { readJourney, recordOrder } from '../event-stats.js';
import { postLiveEvent } from '../event-feed.js';
import { postOrderSheet } from '../order-feed.js';
import { followOrder, retagOrder } from '../order-tags.js';
import { keepCoversOfOrder } from '../ordered-covers.js';
import { automationOn, offerStart, startBooks } from '../book/job.js';
import { appendRows, storefrontRows } from '../sheet.js';
import { isFirstOrder, orderFromWebhook, validSignature } from '../shopify-order.js';
import { trafficSource } from '../traffic-source.js';
import { rawBody } from '../raw-body.js';
import { Step, addStep, linkCustomer, linkOrder } from '../visitor-log.js';
import { syncHardcoverOffer } from '../hardcover-offer.js';


const OWN_HOSTS = allowedHosts();
const OFFER_TOPICS = ['products/create', 'products/update', 'products/delete', 'themes/update', 'themes/publish'];
// App webhooks that move an order's #orders tags, with the order id's field.
const TAG_TOPICS = { 'fulfillments/create': 'order_id', 'fulfillments/update': 'order_id', 'fulfillment_events/create': 'order_id', 'orders/cancelled': 'id' };

async function record(order, payload, requestId) {
  try {
    const { event } = order;
    const source = trafficSource({ params: event.params, referrer: event.referrer, ownHosts: OWN_HOSTS });
    const redis = getRedis();
    const counted = await recordOrder(redis, order.id, event, source);
    if (counted === false) return;
    // Started first so a failure in the steps below can't hold back the print sheet.
    const sheetPosted = postOrderSheet(payload).catch((e) => console.error('[shopify-webhook] order sheet ' + order.id + ' failed:', (e && e.stack) || e));
    waitUntil(sheetPosted);
    if (redis) {
      waitUntil(sheetPosted.then(() => followOrder(redis, order.id)));
      // Off: a Make the book button in the order's post, once the post exists.
      waitUntil(automationOn()
        .then((on) => (on ? startBooks(redis, payload) : sheetPosted.then(() => offerStart(redis, payload))))
        .catch((e) => console.error('[shopify-webhook] books of order ' + order.id + ' not started:', (e && e.stack) || e)));
    }
    waitUntil(keepCoversOfOrder(payload).catch((e) => console.error('[shopify-webhook] covers of order ' + order.id + ' not copied:', (e && e.stack) || e)));
    if (event.checkout.firstOrder === null) event.checkout.firstOrder = await isFirstOrder(order.customerId);
    const journey = await readJourney(redis, order.id);
    const visitor = { ...order.visitor, requestId, id: (journey && journey.visitorId) || '' };
    if (visitor.id) {
      const { orderId, total } = event.checkout;
      await Promise.all([
        linkOrder(redis, visitor.id, [orderId, order.id]),
        addStep(redis, visitor.id, { kind: Step.order, text: orderId + (total ? ' · ' + total.amount + ' ' + total.currency : '') })
      ]);
      if (order.customerId) await linkCustomer(redis, visitor.id, order.customerId, 'ordered');
    }
    const recorded = { visit: null, source, journey };
    const sheet = storefrontRows(event, recorded, visitor);
    if (sheet) sheet.rows = sheet.rows.map((row) => ({ ...row, 'Customer name': order.buyer.name, Email: order.buyer.email }));
    await Promise.all([
      postLiveEvent(event, recorded, visitor),
      sheet && appendRows(sheet.tab, sheet.rows)
    ]);
  } catch (e) {
    console.error('[shopify-webhook] order ' + order.id + ' failed:', (e && e.stack) || e);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method-not-allowed' });
  const raw = await rawBody(req);
  const hmac = req.headers['x-shopify-hmac-sha256'];
  const topic = req.headers['x-shopify-topic'];
  if (OFFER_TOPICS.includes(topic) && validSignature(raw, hmac, process.env.SHOPIFY_CLIENT_SECRET)) {
    res.status(200).end();
    waitUntil(syncHardcoverOffer({ redis: getRedis() })
      .then((r) => { if (r.done && r.done.length) console.log('[hardcover-offer] ' + topic + ' ' + JSON.stringify(r.done)); })
      .catch((e) => console.error('[hardcover-offer] ' + topic + ' sync failed:', (e && e.stack) || e)));
    return;
  }
  if (TAG_TOPICS[topic] && validSignature(raw, hmac, process.env.SHOPIFY_CLIENT_SECRET)) {
    res.status(200).end();
    let id = '';
    try { id = String(JSON.parse(raw.toString('utf8'))[TAG_TOPICS[topic]] || ''); } catch (e) { id = ''; }
    if (/^\d{1,20}$/.test(id)) waitUntil(retagOrder(id));
    return;
  }
  if (!validSignature(raw, hmac)) return res.status(401).json({ error: 'bad-signature' });

  let payload = null;
  let order = null;
  try {
    payload = JSON.parse(raw.toString('utf8'));
    order = orderFromWebhook(payload);
  } catch (e) { order = null; }
  res.status(200).end();
  if (!order || topic !== 'orders/create') return;
  if (order.test) {
    console.log('[shopify-webhook] test order ' + order.event.checkout.orderId + ' left out');
    return;
  }
  waitUntil(record(order, payload, req.headers['x-vercel-id'] || ''));
}
