// POST /api/judgeme-webhook  (also /judgeme-webhook)
// Judge.me's review/created webhook (registered with `/btk reviews-hook`):
// posts each new review's card to #reviews with its thank-you code buttons
// (lib/review-feed.js), once per review.
//
// Signed with JUDGEME_PRIVATE_TOKEN over the raw body → 401 when the
// signature doesn't match, else 200 before posting.

import { waitUntil } from '@vercel/functions';
import { getRedis } from '../lib/redis.js';
import { rawBody } from '../lib/raw-body.js';
import { postReview, reviewFromWebhook, validJudgemeSignature } from '../lib/review-feed.js';

export const config = { api: { bodyParser: false } };

// Node lowercases header names; some proxies rewrite Judge.me's to the X- form.
function signatureOf(headers) {
  return headers['judgeme-hmac-sha256'] || headers['x-judgeme-hmac-sha256'] || headers['judgeme-v2-hmac-sha256'] || '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method-not-allowed' });
  const raw = await rawBody(req);
  if (!validJudgemeSignature(raw, signatureOf(req.headers))) return res.status(401).json({ error: 'bad-signature' });

  let review = null;
  try { review = reviewFromWebhook(JSON.parse(raw.toString('utf8'))); } catch (e) { review = null; }
  res.status(200).end();
  if (!review) return;
  const redis = getRedis();
  if (!redis) return;
  waitUntil(postReview(redis, review).catch((e) => console.error('[judgeme-webhook] review ' + review.id + ' failed:', (e && e.stack) || e)));
}
