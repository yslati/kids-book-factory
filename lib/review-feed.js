// Judge.me reviews into Discord's #reviews (lib/webhooks/judgeme.js): one card
// per new review with its stars, text, photos and videos, and two buttons that
// make the reviewer's thank-you code (lib/review-codes.js, /btk's
// btk:revcode button). The bot posts the card itself (DISCORD_BOT_TOKEN into
// DISCORD_CHANNEL_REVIEWS), because only an app's own messages can carry
// buttons that call it back.
//
// Judge.me signs each webhook with the private API token it was created with
// (JUDGEME_PRIVATE_TOKEN): hex HMAC-SHA256 of the raw body in
// JUDGEME-HMAC-SHA256. `/btk reviews-hook` registers the webhook.
//
// The reviewer's email, needed for the code, is kept in Redis
// (kbf:review:<id>, REVIEW_TTL_S) and only shown once a code is made.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { clip, plain } from './discord.js';

const BOT_API = 'https://discord.com/api/v10';
const JUDGEME_API = 'https://api.judge.me/api/v1';
export const REVIEW_TTL_S = 200 * 24 * 3600;
const GOLD = 0xf5b301;

export function reviewKey(id) {
  return 'kbf:review:' + id;
}

export function validJudgemeSignature(raw, header, secret = process.env.JUDGEME_PRIVATE_TOKEN) {
  if (!secret || typeof header !== 'string' || !/^[0-9a-f]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const given = Buffer.from(header, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function urlOf(media) {
  if (!media) return '';
  if (typeof media === 'string') return media;
  const urls = media.urls || {};
  return String(urls.original || urls.huge || urls.compact || media.url || media.original_url || '');
}

// The fields of a review/created payload this feed uses, or null.
export function reviewFromWebhook(payload) {
  const r = (payload && (payload.review || payload)) || null;
  if (!r || r.id === undefined || r.id === null || !/^\d{1,20}$/.test(String(r.id))) return null;
  const reviewer = r.reviewer || {};
  const pictures = (Array.isArray(r.pictures) ? r.pictures : []).filter((p) => !p || !p.hidden).map(urlOf).filter((u) => /^https:\/\//.test(u));
  const videos = (Array.isArray(r.videos) ? r.videos : []).map(urlOf).filter((u) => /^https:\/\//.test(u));
  return {
    id: String(r.id),
    rating: Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0))),
    title: String(r.title || ''),
    body: String(r.body || ''),
    name: String(reviewer.name || r.reviewer_name || ''),
    email: String(reviewer.email || r.reviewer_email || '').trim().toLowerCase(),
    product: String(r.product_title || ''),
    handle: String(r.product_handle || ''),
    pictures,
    videos,
    hasVideo: videos.length > 0 || r.has_published_videos === true,
    verified: String(r.verified || ''),
    createdAt: String(r.created_at || '')
  };
}

function stars(n) {
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

function firstName(name) {
  return plain(String(name).trim().split(/\s+/)[0] || 'A customer');
}

export function codeButtons(id, review, { disabled = false } = {}) {
  return [{
    type: 1,
    components: [
      { type: 2, style: review.pictures.length ? 3 : 2, label: '5% code (photo)', custom_id: 'btk:revcode:' + id + ':photo', disabled },
      { type: 2, style: review.hasVideo ? 3 : 2, label: '15% code (video)', custom_id: 'btk:revcode:' + id + ':video', disabled }
    ]
  }];
}

// The #reviews card: no email, which stays in Redis until a code is made.
export function reviewCard(review, { storeUrl = process.env.STORE_URL || '' } = {}) {
  const media = [];
  if (review.pictures.length) media.push(review.pictures.length + (review.pictures.length === 1 ? ' photo' : ' photos'));
  if (review.hasVideo) media.push(review.videos.length > 1 ? review.videos.length + ' videos' : 'video');
  const lines = [];
  if (review.title) lines.push('**' + plain(clip(review.title, 200)) + '**');
  if (review.body) lines.push(plain(clip(review.body, 3000)));
  const fields = [
    { name: 'Reviewer', value: firstName(review.name) + (review.verified === 'buyer' ? ' · verified buyer' : ''), inline: true },
    { name: 'Media', value: media.length ? media.join(' + ') : 'none', inline: true }
  ];
  review.videos.slice(0, 3).forEach((u, i) => fields.push({ name: 'Video ' + (i + 1), value: u, inline: false }));
  const base = String(storeUrl).replace(/\/+$/, '');
  const embed = {
    color: GOLD,
    title: clip(stars(review.rating) + '  ' + (review.product || 'Store review'), 256),
    description: lines.join('\n\n') || '—',
    fields,
    timestamp: review.createdAt || new Date().toISOString()
  };
  if (base && /^[a-z0-9-]{1,200}$/.test(review.handle)) embed.url = base + '/products/' + review.handle;
  if (review.pictures[0]) embed.image = { url: review.pictures[0] };
  const extra = review.pictures.slice(1, 4).map((u) => ({ url: embed.url || base || 'https://judge.me', image: { url: u } }));
  return { embeds: [embed, ...extra], components: codeButtons(review.id, review), allowed_mentions: { parse: [] } };
}

function bot(path, init = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return Promise.resolve(null);
  return fetch(BOT_API + path, {
    ...init,
    headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
}

// Keeps the review (with its email) for the code buttons, then posts its card
// once per review. true when posted.
export async function postReview(redis, review, { post = bot, channel = process.env.DISCORD_CHANNEL_REVIEWS } = {}) {
  if (!channel || !/^\d{5,25}$/.test(channel)) {
    console.warn('[reviews] DISCORD_CHANNEL_REVIEWS is not set; review ' + review.id + ' not posted');
    return false;
  }
  const key = reviewKey(review.id);
  const fresh = await redis.hsetnx(key, 'email', review.email);
  if (!fresh) return false;
  await redis.hset(key, { name: review.name, product: review.product, data: JSON.stringify({ ...review, email: '' }) });
  await redis.expire(key, REVIEW_TTL_S);
  const res = await post('/channels/' + channel + '/messages', { method: 'POST', body: JSON.stringify(reviewCard(review)) });
  if (!res || !res.ok) {
    const text = res ? (await res.text()).slice(0, 300) : 'no DISCORD_BOT_TOKEN';
    console.error('[reviews] card for review ' + review.id + ' not posted: ' + (res ? res.status + ' ' : '') + text);
    await redis.del(key);
    return false;
  }
  return true;
}

// Registers the review/created webhook with Judge.me, once. A message for /btk.
export async function registerJudgemeWebhook({
  token = process.env.JUDGEME_PRIVATE_TOKEN,
  shop = process.env.SHOPIFY_SHOP,
  url = process.env.JUDGEME_WEBHOOK_URL || 'https://kids-book-factory.vercel.app/judgeme-webhook',
  request = fetch
} = {}) {
  if (!token || !shop) return 'Set JUDGEME_PRIVATE_TOKEN (Judge.me → Settings → Integrations → Developers) and SHOPIFY_SHOP in Vercel first.';
  const call = (method, body) => request(JUDGEME_API + '/webhooks?shop_domain=' + encodeURIComponent(shop), {
    method,
    headers: { 'X-Api-Token': token, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000)
  });
  const list = await call('GET');
  if (!list.ok) return 'Judge.me refused the webhook list (' + list.status + '). Check the private token and that your plan allows the API.';
  const hooks = ((await list.json()) || {}).webhooks || [];
  if (hooks.some((h) => h && h.key === 'review/created' && h.url === url)) return 'Already set: Judge.me sends new reviews to ' + url + '.';
  const made = await call('POST', { webhook: { key: 'review/created', url } });
  if (!made.ok) return 'Judge.me refused the webhook (' + made.status + '): ' + clip(await made.text(), 300);
  return 'Done: Judge.me now sends every new review to ' + url + ', and its card lands in #reviews.';
}
