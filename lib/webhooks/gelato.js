// POST /gelato-webhook (api/webhook/[source].js)
// Gelato's order webhooks (order_status_updated,
// order_item_tracking_code_updated; set in the Gelato dashboard → Developer →
// Webhooks). Gelato doesn't sign them, so the body is only a hint: the order
// is read back from Gelato's API, and only orders sent from here are acted on
// (syncTracking in lib/book/job.js), and its status retags the order's
// #orders post (lib/order-tags.js). Answers 500 when the tracking couldn't be
// copied: Gelato then tries again (3 times, 5 s apart).

import { waitUntil } from '@vercel/functions';
import { getRedis } from '../redis.js';
import { rawBody } from '../raw-body.js';
import { syncTracking } from '../book/job.js';
import { noteGelatoStatus } from '../order-tags.js';

export default async function handler(req, res, { redis = getRedis(), sync = syncTracking, note = noteGelatoStatus } = {}) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method-not-allowed' });
  let id = '';
  try {
    const event = JSON.parse((await rawBody(req)).toString('utf8'));
    id = String((event && event.orderId) || '');
  } catch (e) {
    id = '';
  }
  if (!redis || !/^[0-9a-f-]{36}$/i.test(id)) return res.status(200).end();
  waitUntil(note(redis, id).catch((e) => console.error('[gelato-webhook] status of order ' + id + ' not noted:', (e && e.message) || e)));
  try {
    await sync(redis, id);
  } catch (e) {
    console.error('[gelato-webhook] order ' + id + ' failed:', (e && e.stack) || e);
    return res.status(500).end();
  }
  return res.status(200).end();
}
