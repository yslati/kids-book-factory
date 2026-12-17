// Shopify's order webhook: signature, what's kept from an order, and the intake.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import webhook from '../lib/webhooks/shopify.js';
import { isFirstOrder, orderFromWebhook, validSignature } from '../lib/shopify-order.js';

const SECRET = 'test-webhook-secret';
const sign = (body, secret = SECRET) => createHmac('sha256', secret).update(body).digest('base64');

const ORDER = {
  id: 6812345678901,
  name: '#btk-1009',
  test: false,
  currency: 'USD',
  total_price: '50.18',
  email: 'parent@example.com',
  landing_site: '/products/the-ice-hockey-comeback?utm_source=google&utm_medium=product_sync&name=Emma',
  referring_site: 'https://www.google.com/search?q=hockey+book',
  customer: { id: 31427367502074, first_name: 'Ann', email: 'parent@example.com', orders_count: 1 },
  shipping_address: { first_name: 'Ann', address1: '1 Rue X', city: 'Lyon', country_code: 'fr' },
  client_details: { browser_ip: '203.0.113.7', user_agent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36' },
  discount_codes: [{ code: 'WELCOME10', amount: '5.00', type: 'percentage' }],
  line_items: [{ title: 'The Ice Hockey Comeback', variant_title: 'Hardcover', quantity: 1, price: '44.99', properties: [{ name: "Child's name", value: 'Emma' }] }]
};

test('signature: the base64 HMAC-SHA256 of the raw body with the store key', () => {
  const body = Buffer.from(JSON.stringify(ORDER));
  assert.equal(validSignature(body, sign(body), SECRET), true);
  assert.equal(validSignature(body, sign(body, 'other'), SECRET), false);
  assert.equal(validSignature(Buffer.from(body.toString() + ' '), sign(body), SECRET), false);
  assert.equal(validSignature(body, '', SECRET), false);
  assert.equal(validSignature(body, sign(body), ''), false, 'no key, nothing passes');
});

test('an order keeps books, prices, codes, campaign tags, country and browser; people only in buyer', () => {
  const order = orderFromWebhook(ORDER);
  assert.equal(order.id, '6812345678901');
  assert.equal(order.test, false);
  assert.deepEqual(order.event.checkout, {
    orderId: '#btk-1009',
    firstOrder: true,
    total: { amount: 50.18, currency: 'USD' },
    items: [{ title: 'The Ice Hockey Comeback', variant: 'Hardcover', quantity: 1, price: { amount: 44.99, currency: 'USD' } }],
    discounts: ['WELCOME10']
  });
  assert.equal(order.event.name, 'checkout_completed');
  assert.equal(order.event.path, '/products/the-ice-hockey-comeback');
  assert.deepEqual(order.event.params, { utm_source: 'google', utm_medium: 'product_sync' });
  assert.equal(order.event.referrer, 'https://www.google.com');
  assert.equal(order.visitor.country, 'FR');
  assert.equal(order.visitor.city, '');
  assert.equal(order.visitor.ip, '');
  assert.equal(order.customerId, '31427367502074');
  assert.deepEqual(order.buyer, { name: 'Ann', email: 'parent@example.com' });
  assert.ok(!/Emma|Ann|parent@|Lyon|Rue|203\.0\.113/.test(JSON.stringify({ event: order.event, visitor: order.visitor })));
});

test('an order without a landing page, customer or address still works', () => {
  const order = orderFromWebhook({ id: 1, name: '#btk-1', currency: 'USD', total_price: '0.00', line_items: [] });
  assert.equal(order.event.path, '/');
  assert.equal(order.event.checkout.firstOrder, null);
  assert.equal(order.customerId, '');
  assert.deepEqual(order.buyer, { name: '', email: '' });
  assert.equal(order.visitor.country, '');
  assert.equal(orderFromWebhook(null), null);
  assert.equal(orderFromWebhook({ name: 'no id' }), null);
});

test('first order: from the customer\'s order count in Shopify, null when unknown', async (t) => {
  const saved = { shop: process.env.SHOPIFY_SHOP, token: process.env.SHOPIFY_ADMIN_TOKEN };
  process.env.SHOPIFY_SHOP = 'test.myshopify.com';
  process.env.SHOPIFY_ADMIN_TOKEN = 'token';
  t.after(() => {
    for (const [key, value] of [['SHOPIFY_SHOP', saved.shop], ['SHOPIFY_ADMIN_TOKEN', saved.token]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  t.mock.method(console, 'error', () => {});
  const asked = [];
  const count = (n) => async (q, vars) => { asked.push(vars.id); return { customer: n === undefined ? null : { numberOfOrders: n } }; };
  assert.equal(await isFirstOrder('31427367502074', count('1')), true);
  assert.equal(asked[0], 'gid://shopify/Customer/31427367502074');
  assert.equal(await isFirstOrder('31427367502074', count('3')), false);
  assert.equal(await isFirstOrder('31427367502074', count('0')), null, 'count not updated yet');
  assert.equal(await isFirstOrder('31427367502074', count()), null, 'customer not found');
  assert.equal(await isFirstOrder('31427367502074', async () => { throw new Error('shopify-admin-403'); }), null);
  assert.equal(await isFirstOrder('', count('1')), null, 'guest checkout');
  assert.equal(asked.length, 4, 'no lookup without a customer');
});

function res() {
  return {
    statusCode: 200, body: undefined,
    setHeader() {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; }
  };
}
function req(body, headers = {}) {
  const raw = Buffer.from(body);
  const r = Readable.from([raw.subarray(0, 10), raw.subarray(10)]);
  r.method = 'POST';
  r.url = '/api/shopify-webhook';
  r.headers = { 'content-type': 'application/json', 'x-shopify-topic': 'orders/create', 'x-shopify-hmac-sha256': sign(raw), ...headers };
  return r;
}

// What @vercel/node's helpers (3.x, restoreBody) leave behind: the request
// already read, its body replayed to 'data' and 'end' listeners only.
function readByVercel(r, raw) {
  const replay = new PassThrough();
  const on = replay.on.bind(replay);
  const originalOn = r.on.bind(r);
  r.read = replay.read.bind(replay);
  r.on = r.addListener = (name, cb) => (name === 'data' || name === 'end' ? on(name, cb) : originalOn(name, cb));
  replay.write(raw);
  replay.end();
  return r;
}

test('intake: signed orders get 200, anything else 401, wrong method 405', async (t) => {
  const saved = process.env.SHOPIFY_WEBHOOK_SECRET;
  process.env.SHOPIFY_WEBHOOK_SECRET = SECRET;
  t.after(() => { if (saved === undefined) delete process.env.SHOPIFY_WEBHOOK_SECRET; else process.env.SHOPIFY_WEBHOOK_SECRET = saved; });
  const logs = [];
  t.mock.method(console, 'log', (...a) => logs.push(a.join(' ')));

  let r = res();
  await webhook(req(JSON.stringify({ ...ORDER, test: true })), r);
  assert.equal(r.statusCode, 200);
  assert.ok(logs.some((l) => l.includes('test order #btk-1009 left out')));

  r = res();
  await webhook(req(JSON.stringify(ORDER)), r);
  assert.equal(r.statusCode, 200, 'a real order');

  const body = JSON.stringify(ORDER);
  const drained = req(body);
  drained.resume();
  await new Promise((done) => drained.on('end', done));
  r = res();
  await webhook(readByVercel(drained, Buffer.from(body)), r);
  assert.equal(r.statusCode, 200, 'the body as Vercel hands it over');

  r = res();
  await webhook(req(JSON.stringify(ORDER), { 'x-shopify-hmac-sha256': sign('{}') }), r);
  assert.equal(r.statusCode, 401);

  r = res();
  await webhook(req('not json'), r);
  assert.equal(r.statusCode, 200, 'signed but unreadable: acknowledged so Shopify stops retrying');

  const get = req('{}');
  get.method = 'GET';
  r = res();
  await webhook(get, r);
  assert.equal(r.statusCode, 405);
});

test('app webhooks: a product or theme change signed with the app secret is taken; others are refused', async (t) => {
  const saved = { app: process.env.SHOPIFY_CLIENT_SECRET, store: process.env.SHOPIFY_WEBHOOK_SECRET };
  process.env.SHOPIFY_CLIENT_SECRET = 'test-app-secret';
  process.env.SHOPIFY_WEBHOOK_SECRET = SECRET;
  t.after(() => {
    for (const [k, v] of [['SHOPIFY_CLIENT_SECRET', saved.app], ['SHOPIFY_WEBHOOK_SECRET', saved.store]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  t.mock.method(console, 'error', () => {});
  const body = JSON.stringify({ id: 1 });
  let r = res();
  await webhook(req(body, { 'x-shopify-topic': 'products/update', 'x-shopify-hmac-sha256': sign(body, 'test-app-secret') }), r);
  assert.equal(r.statusCode, 200);
  r = res();
  await webhook(req(body, { 'x-shopify-topic': 'products/update', 'x-shopify-hmac-sha256': sign(body, 'someone-else') }), r);
  assert.equal(r.statusCode, 401);
  r = res();
  await webhook(req(body, { 'x-shopify-topic': 'orders/create', 'x-shopify-hmac-sha256': sign(body, 'test-app-secret') }), r);
  assert.equal(r.statusCode, 401, 'the app secret only opens the offer topics');
});
