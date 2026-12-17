// #orders forum tags from the order's Shopify, book and Gelato state.

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTags, booksStage, followOrder, noteGelatoStatus, refreshOrderTags, retagOrder, shopifyStage, tagNames } from '../lib/order-tags.js';

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-17T12:00:00Z');

// The Upstash calls order-tags makes, over plain maps.
function fakeRedis(values = {}, hashes = {}) {
  const kv = new Map(Object.entries(values));
  const h = (key) => {
    if (!hashes[key]) hashes[key] = {};
    return hashes[key];
  };
  return {
    kv, hashes,
    get: async (k) => kv.get(k) ?? null,
    mget: async (...keys) => keys.map((k) => kv.get(k) ?? null),
    hgetall: async (key) => (Object.keys(h(key)).length ? { ...h(key) } : null),
    hget: async (key, field) => h(key)[field] ?? null,
    hexists: async (key, field) => (field in h(key) ? 1 : 0),
    hset: async (key, obj) => { Object.assign(h(key), obj); },
    hsetnx: async (key, field, value) => { if (field in h(key)) return 0; h(key)[field] = value; return 1; },
    hdel: async (key, ...fields) => { for (const f of fields) delete h(key)[f]; }
  };
}

const entry = (extra = {}) => JSON.stringify({ at: NOW - DAY, express: false, returning: false, ...extra });
const order = (id, extra = {}) => ({ legacyResourceId: id, cancelledAt: null, displayFulfillmentStatus: 'UNFULFILLED', fulfillments: [], ...extra });
const queryOf = (nodes) => async (q, vars) => ({ nodes: vars.ids.map((g) => nodes[g.split('/').pop()] || null) });

test('books: waiting for review wins, else the least advanced book', () => {
  assert.equal(booksStage([]), 0);
  assert.equal(booksStage(['planning']), 1);
  assert.equal(booksStage(['submitted', 'images']), 2);
  assert.equal(booksStage(['building']), 2);
  assert.equal(booksStage(['submitted', 'drawing']), 1);
  assert.equal(booksStage(['approved', 'submitted']), 3);
  assert.equal(booksStage(['failed']), 1);
});

test('shopify: in progress, any fulfillment shipped, all delivered', () => {
  assert.equal(shopifyStage(order('1')), 0);
  assert.equal(shopifyStage(order('1', { displayFulfillmentStatus: 'IN_PROGRESS' })), 1);
  assert.equal(shopifyStage(order('1', { displayFulfillmentStatus: 'FULFILLED', fulfillments: [{ status: 'SUCCESS', displayStatus: 'CONFIRMED' }] })), 4);
  assert.equal(shopifyStage(order('1', { displayFulfillmentStatus: 'FULFILLED', fulfillments: [{ status: 'SUCCESS', displayStatus: 'DELIVERED' }] })), 5);
  assert.equal(shopifyStage(order('1', { displayFulfillmentStatus: 'PARTIALLY_FULFILLED', fulfillments: [{ status: 'SUCCESS', displayStatus: 'DELIVERED' }] })), 4);
  assert.equal(shopifyStage(order('1', { fulfillments: [{ status: 'CANCELLED', displayStatus: 'CANCELED' }] })), 0);
});

test('tag names: the stage, then express and returning', () => {
  assert.deepEqual(tagNames({ express: true, returning: true }, 2), ['Waiting for review', 'Express', 'Returning']);
  assert.deepEqual(tagNames({}, 0), ['New']);
});

// A forum with every tag, plus one added by hand.
const FORUM = { new: 'n', 'in progress': 'p', 'waiting for review': 'w', 'at printer': 'a', shipped: 's', delivered: 'd', express: 'e', returning: 'r', 'gift wrap': 'g' };

function fakeBot(thread) {
  const calls = [];
  const call = async (path, init = {}) => {
    calls.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => thread, text: async () => '' };
  };
  return { calls, call };
}

test('applyTags swaps its own tags and keeps ones added by hand', async () => {
  const bot = fakeBot({ applied_tags: ['n', 'g'], thread_metadata: { archived: false } });
  assert.equal(await applyTags('t1', ['In progress', 'Express'], { call: bot.call, tags: async () => FORUM }), true);
  assert.deepEqual(bot.calls.map((c) => c.method), ['GET', 'PATCH']);
  assert.deepEqual(bot.calls[1].body, { applied_tags: ['p', 'e', 'g'] });
});

test('applyTags opens an archived post and archives it again', async () => {
  const bot = fakeBot({ applied_tags: ['s'], thread_metadata: { archived: true } });
  assert.equal(await applyTags('t1', ['Delivered'], { call: bot.call, tags: async () => FORUM }), true);
  assert.deepEqual(bot.calls.slice(1).map((c) => c.body), [{ archived: false, applied_tags: ['d'] }, { archived: true }]);
});

test('applyTags does nothing while the forum has no tags', async () => {
  const bot = fakeBot({ applied_tags: [] });
  assert.equal(await applyTags('t1', ['New'], { call: bot.call, tags: async () => ({}) }), false);
  assert.equal(bot.calls.length, 0);
});

test('refresh takes the furthest stage of Shopify, the books and Gelato', async () => {
  const redis = fakeRedis({
    'kbf:discord:thread:orders:1': 't1', 'kbf:discord:thread:orders:2': 't2', 'kbf:discord:thread:orders:3': 't3',
    'kbf:bookorder:1': JSON.stringify({ items: ['01', '02'] }),
    'kbf:book:1:01': JSON.stringify({ status: 'submitted' }), 'kbf:book:1:02': JSON.stringify({ status: 'review' })
  }, {
    'kbf:ordertags': { 1: entry({ express: true }), 2: entry({ returning: true }), 3: entry() },
    'kbf:ordertags:applied': { 2: 'In progress,Returning' },
    'kbf:ordertags:gelato': { 3: 'in_transit' }
  });
  const applied = [];
  const result = await refreshOrderTags(redis, {
    query: queryOf({ 1: order('1', { displayFulfillmentStatus: 'IN_PROGRESS' }), 2: order('2', { displayFulfillmentStatus: 'IN_PROGRESS' }), 3: order('3') }),
    apply: async (thread, names) => { applied.push([thread, names]); return true; },
    now: NOW
  });
  assert.deepEqual(applied, [['t1', ['Waiting for review', 'Express']], ['t3', ['Shipped']]]);
  assert.deepEqual(result, { checked: 3, tagged: 2, done: 0 });
  assert.equal(redis.hashes['kbf:ordertags:applied'][1], 'Waiting for review,Express');
});

test('refresh stops following delivered, cancelled, deleted, postless and old orders', async () => {
  const redis = fakeRedis({ 'kbf:discord:thread:orders:1': 't1', 'kbf:discord:thread:orders:4': 't4', 'kbf:discord:thread:orders:2': 't2', 'kbf:discord:thread:orders:3': 't3' }, {
    'kbf:ordertags': { 1: entry(), 2: entry(), 3: entry(), 4: entry({ at: NOW - 61 * DAY, returning: true }), 5: entry() },
    'kbf:ordertags:gelato': { 1: 'delivered' }
  });
  const applied = [];
  const result = await refreshOrderTags(redis, {
    query: queryOf({ 1: order('1'), 2: order('2', { cancelledAt: '2026-12-16T00:00:00Z' }), 4: order('4', { displayFulfillmentStatus: 'IN_PROGRESS' }), 5: order('5') }),
    apply: async (thread, names) => { applied.push([thread, names]); return true; },
    now: NOW
  });
  assert.deepEqual(applied, [['t1', ['Delivered']], ['t4', ['In progress', 'Returning']]]);
  assert.deepEqual(result, { checked: 5, tagged: 2, done: 5 });
  for (const key of ['kbf:ordertags', 'kbf:ordertags:applied', 'kbf:ordertags:gelato']) assert.deepEqual(redis.hashes[key], {});
});

test('refresh keeps an order whose tags could not be set, to try again', async () => {
  const redis = fakeRedis({ 'kbf:discord:thread:orders:1': 't1' }, { 'kbf:ordertags': { 1: entry() } });
  const result = await refreshOrderTags(redis, { query: queryOf({ 1: order('1') }), apply: async () => false, now: NOW });
  assert.deepEqual(result, { checked: 1, tagged: 0, done: 0 });
  assert.ok(redis.hashes['kbf:ordertags'][1]);
  assert.deepEqual(redis.hashes['kbf:ordertags:applied'] || {}, {});
});

test('a second order is returning and marks the first one returning too', async () => {
  const redis = fakeRedis({}, { 'kbf:ordertags': { 8: entry() } });
  const refreshed = [];
  const first = (id, title) => ({ legacyResourceId: id, createdAt: '2026-11-01T10:00:00Z', shippingLine: { title } });
  const query = async () => ({ order: {
    createdAt: '2026-12-16T10:00:00Z', shippingLine: { title: 'Express delivery', code: 'x' },
    customer: { orders: { nodes: [first('7', 'Express delivery'), first('8', 'Standard'), { legacyResourceId: '9' }] } }
  } });
  await followOrder(redis, 9, { query, refresh: async (r, { ids }) => refreshed.push(ids) });
  const saved = (id) => JSON.parse(redis.hashes['kbf:ordertags'][id]);
  assert.deepEqual(saved(9), { at: Date.parse('2026-12-16T10:00:00Z'), express: true, returning: true });
  assert.deepEqual(saved(7), { at: Date.parse('2026-11-01T10:00:00Z'), express: true, returning: true });
  assert.equal(saved(8).returning, true);
  assert.equal(saved(8).express, false);
  assert.deepEqual(refreshed, [['9', '7', '8']]);
});

test('a first order with standard shipping is neither express nor returning', async () => {
  const redis = fakeRedis();
  const refreshed = [];
  const query = async () => ({ order: { createdAt: '2026-12-16T10:00:00Z', shippingLine: { title: 'Standard' }, customer: { orders: { nodes: [{ legacyResourceId: '9' }] } } } });
  await followOrder(redis, '9', { query, refresh: async (r, { ids }) => refreshed.push(ids) });
  assert.deepEqual(refreshed, [['9']]);
  const saved = JSON.parse(redis.hashes['kbf:ordertags'][9]);
  assert.equal(saved.express, false);
  assert.equal(saved.returning, false);
});

test('a Gelato status change retags its order; others are ignored', async () => {
  const redis = fakeRedis({ 'kbf:gelato:g1': '1', 'kbf:gelato:g2': '2' }, { 'kbf:ordertags': { 1: entry() } });
  const refreshed = [];
  const refresh = async (r, { ids }) => refreshed.push(ids);
  const get = async () => ({ fulfillmentStatus: 'delivered' });
  await noteGelatoStatus(redis, 'g1', { get, refresh });
  await noteGelatoStatus(redis, 'g1', { get, refresh });
  await noteGelatoStatus(redis, 'g2', { get, refresh });
  assert.equal(redis.hashes['kbf:ordertags:gelato'][1], 'delivered');
  assert.deepEqual(refreshed, [['1']]);
});

test('retagOrder uses a book status that is not saved yet', async () => {
  const redis = fakeRedis({
    'kbf:discord:thread:orders:1': 't1',
    'kbf:bookorder:1': JSON.stringify({ items: ['01'] }),
    'kbf:book:1:01': JSON.stringify({ status: 'drawing' })
  }, { 'kbf:ordertags': { 1: entry() }, 'kbf:ordertags:applied': { 1: 'In progress' } });
  const applied = [];
  await retagOrder('1', {
    redis, book: { itemId: '01', status: 'images' }, now: NOW,
    query: queryOf({ 1: order('1', { displayFulfillmentStatus: 'IN_PROGRESS' }) }),
    apply: async (thread, names) => { applied.push([thread, names]); return true; }
  });
  assert.deepEqual(applied, [['t1', ['Waiting for review']]]);
});

test('retagOrder never throws', async () => {
  const redis = fakeRedis({}, { 'kbf:ordertags': { 1: entry() } });
  await retagOrder('1', { redis, query: async () => { throw new Error('down'); } });
  await retagOrder('1', { redis: null });
});
