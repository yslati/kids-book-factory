import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { postReview, registerJudgemeWebhook, reviewCard, reviewFromWebhook, reviewKey, validJudgemeSignature } from '../lib/review-feed.js';
import { CODE_DAYS, createReviewCode, discountInput, newCode } from '../lib/review-codes.js';
import { respond } from '../lib/btk-bot.js';

const ADMIN = { permissions: String(1n << 3n), user: { username: 'yassin' } };

const PAYLOAD = {
  review: {
    id: 4242,
    title: 'Perfect gift',
    body: 'He loved seeing himself in the story.',
    rating: 5,
    product_title: 'Football Final Miracle',
    product_handle: 'football-final-miracle',
    reviewer: { name: 'Anna Schmidt', email: 'Anna@Example.com' },
    verified: 'buyer',
    has_published_videos: true,
    pictures: [{ urls: { original: 'https://judgeme.imgix.net/a.jpg' } }, { urls: { original: 'https://judgeme.imgix.net/b.jpg' }, hidden: true }],
    created_at: '2026-12-05T10:00:00Z'
  }
};

function fakeRedis() {
  const hashes = new Map();
  return {
    hashes,
    hsetnx(k, f, v) { const h = hashes.get(k) || {}; if (f in h) return 0; h[f] = v; hashes.set(k, h); return 1; },
    hset(k, o) { hashes.set(k, { ...(hashes.get(k) || {}), ...o }); return 1; },
    hgetall(k) { return hashes.get(k) || null; },
    hdel(k, f) { const h = hashes.get(k); if (h) delete h[f]; return 1; },
    expire() { return 1; },
    del(k) { hashes.delete(k); return 1; }
  };
}

test('signature: hex HMAC-SHA256 of the raw body with the private token', () => {
  const raw = Buffer.from(JSON.stringify(PAYLOAD));
  const sig = createHmac('sha256', 'tok').update(raw).digest('hex');
  assert.equal(validJudgemeSignature(raw, sig, 'tok'), true);
  assert.equal(validJudgemeSignature(raw, sig, 'other'), false);
  assert.equal(validJudgemeSignature(raw, 'nothex', 'tok'), false);
  assert.equal(validJudgemeSignature(raw, sig, ''), false);
});

test('reviewFromWebhook reads the fields and skips hidden photos', () => {
  const r = reviewFromWebhook(PAYLOAD);
  assert.equal(r.id, '4242');
  assert.equal(r.email, 'anna@example.com');
  assert.deepEqual(r.pictures, ['https://judgeme.imgix.net/a.jpg']);
  assert.equal(r.hasVideo, true);
  assert.equal(reviewFromWebhook({ review: { id: 'x' } }), null);
});

test('card shows stars, first name and media, never the email', () => {
  const card = reviewCard(reviewFromWebhook(PAYLOAD), { storeUrl: 'https://booktokids.com' });
  const text = JSON.stringify(card);
  assert.match(card.embeds[0].title, /^★★★★★/);
  assert.equal(card.embeds[0].url, 'https://booktokids.com/products/football-final-miracle');
  assert.ok(!text.includes('example.com'));
  assert.ok(!text.includes('Schmidt'));
  const [photo, video] = card.components[0].components;
  assert.equal(photo.custom_id, 'btk:revcode:4242:photo');
  assert.equal(video.custom_id, 'btk:revcode:4242:video');
  assert.equal(video.style, 3);
});

test('postReview posts once per review and keeps the email', async () => {
  const redis = fakeRedis();
  const calls = [];
  const post = async (path, init) => { calls.push([path, JSON.parse(init.body)]); return { ok: true }; };
  const review = reviewFromWebhook(PAYLOAD);
  assert.equal(await postReview(redis, review, { post, channel: '1578795845174829137' }), true);
  assert.equal(await postReview(redis, review, { post, channel: '1578795845174829137' }), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/channels/1578795845174829137/messages');
  assert.equal(redis.hashes.get(reviewKey('4242')).email, 'anna@example.com');
});

test('postReview forgets the review when Discord refuses, so a retry posts it', async () => {
  const redis = fakeRedis();
  const post = async () => ({ ok: false, status: 403, text: async () => 'Missing Access' });
  assert.equal(await postReview(redis, reviewFromWebhook(PAYLOAD), { post, channel: '1578795845174829137' }), false);
  assert.equal(redis.hashes.has(reviewKey('4242')), false);
});

test('codes: single use, 6 months, tied to the customer when known', () => {
  const now = new Date('2026-12-05T00:00:00Z');
  const input = discountInput({ code: 'THANKS15-ABCDEF', kind: 'video', reviewId: '4242', customerId: '77', now });
  assert.equal(input.customerGets.value.percentage, 0.15);
  assert.equal(input.usageLimit, 1);
  assert.deepEqual(input.context, { customers: { add: ['gid://shopify/Customer/77'] } });
  assert.equal(new Date(input.endsAt) - now, CODE_DAYS * 86400000);
  assert.deepEqual(discountInput({ code: 'X', kind: 'photo', reviewId: '1', now }).context, { all: 'ALL' });
  assert.match(newCode('photo'), /^THANKS5-[A-HJ-NP-Z2-9]{6}$/);
});

test('createReviewCode retries a taken code and surfaces other errors', async () => {
  let n = 0;
  const query = async () => (++n === 1
    ? { discountCodeBasicCreate: { userErrors: [{ field: ['basicCodeDiscount', 'code'], message: 'Code must be unique' }] } }
    : { discountCodeBasicCreate: { codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/1' }, userErrors: [] } });
  const made = await createReviewCode({ kind: 'photo', reviewId: '1', query });
  assert.equal(n, 2);
  assert.match(made.code, /^THANKS5-/);
  await assert.rejects(createReviewCode({ kind: 'photo', reviewId: '1', query: async () => ({ discountCodeBasicCreate: { userErrors: [{ field: ['x'], message: 'Nope' }] } }) }), /Nope/);
});

test('code button: admins only, one code per review, shown on the card', async () => {
  const redis = fakeRedis();
  await postReview(redis, reviewFromWebhook(PAYLOAD), { post: async () => ({ ok: true }), channel: '1578795845174829137' });
  const made = [];
  const deps = {
    redis,
    customerOfEmail: async (email) => (email === 'anna@example.com' ? '77' : ''),
    createReviewCode: async (args) => { made.push(args); return { code: 'THANKS15-ABCDEF', endsAt: '2027-06-06T00:00:00.000Z', tied: true }; },
    now: () => new Date('2026-12-05T00:00:00Z')
  };
  const press = (member) => respond({ type: 3, member, data: { custom_id: 'btk:revcode:4242:video' } }, deps);

  const denied = await press({ permissions: '0', user: { username: 'guest' } });
  assert.match(denied.data.content, /Only server admins/);

  const res = await press(ADMIN);
  assert.equal(res.type, 7);
  assert.deepEqual(made[0], { kind: 'video', reviewId: '4242', customerId: '77', now: deps.now() });
  const fieldText = res.data.embeds[0].fields.at(-1).value;
  assert.match(fieldText, /THANKS15-ABCDEF/);
  assert.match(fieldText, /anna@example.com/);
  assert.ok(res.data.components[0].components.every((b) => b.disabled));

  const again = await press(ADMIN);
  assert.match(again.data.content, /already has its code/);
  assert.equal(made.length, 1);
});

test('code button: a Shopify failure frees the review for another try', async () => {
  const redis = fakeRedis();
  await postReview(redis, reviewFromWebhook(PAYLOAD), { post: async () => ({ ok: true }), channel: '1578795845174829137' });
  const deps = { redis, customerOfEmail: async () => '', createReviewCode: async () => { throw new Error('shopify-graphql-error'); }, now: () => new Date() };
  const res = await respond({ type: 3, member: ADMIN, data: { custom_id: 'btk:revcode:4242:photo' } }, deps);
  assert.match(res.data.content, /write_discounts/);
  assert.equal(redis.hashes.get(reviewKey('4242')).code, undefined);
});

test('registerJudgemeWebhook adds review/created once', async () => {
  const sent = [];
  let hooks = [];
  const request = async (url, init) => {
    sent.push([init.method, init.headers['X-Api-Token']]);
    if (init.method === 'GET') return { ok: true, json: async () => ({ webhooks: hooks }) };
    hooks = [JSON.parse(init.body).webhook];
    return { ok: true, text: async () => '' };
  };
  const opts = { token: 'tok', shop: 'shop.myshopify.com', url: 'https://x.test/judgeme-webhook', request };
  assert.match(await registerJudgemeWebhook(opts), /^Done/);
  assert.match(await registerJudgemeWebhook(opts), /^Already set/);
  assert.deepEqual(sent.map((s) => s[0]), ['GET', 'POST', 'GET']);
  assert.match(await registerJudgemeWebhook({ ...opts, token: '' }), /JUDGEME_PRIVATE_TOKEN/);
});
