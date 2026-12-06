// lib/ordered-covers.js: ordered covers are copied to orders/ once.
// Shopify and R2 are fakes; no network calls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { coverKey, keepCoversOfOrder, keepOrderedCovers, orderedKey, orderQuery } from '../lib/ordered-covers.js';

const R2 = 'https://pub-abc.r2.dev/previews/emma_5_en_the-winning-goal_k3x9p2m7q1.jpg';

test('coverKey reads our cover URLs and nothing else', () => {
  assert.equal(coverKey(R2), 'previews/emma_5_en_the-winning-goal_k3x9p2m7q1.jpg');
  assert.equal(coverKey('https://images.booktokids.com/previews/a_b.jpg'), 'previews/a_b.jpg');
  assert.equal(coverKey('https://api.booktokids.com/api/cover?key=previews%2Fa_b.png'), 'previews/a_b.png');
  assert.equal(coverKey('https://pub-abc.r2.dev/photos/a.jpg'), '');
  assert.equal(coverKey('http://pub-abc.r2.dev/previews/a.jpg'), '');
  assert.equal(coverKey('not a url'), '');
  assert.equal(orderedKey('previews/a_b.jpg'), 'orders/a_b.jpg');
});

test('orderQuery covers the last days, or every order', () => {
  assert.equal(orderQuery({ days: 7, now: new Date('2026-12-06T12:00:00Z') }), 'created_at:>=2026-11-29');
  assert.equal(orderQuery({ all: true }), null);
});

function order(name, ...urls) {
  return { name, lineItems: { nodes: urls.map((u) => ({ customAttributes: [{ key: "Child's name", value: 'Emma' }, { key: '_preview_url', value: u }] })) } };
}

test('copies each ordered cover once, across pages, and reports missing ones', async () => {
  const stored = new Set(['previews/a.jpg', 'previews/b.jpg', 'orders/b.jpg']);
  const copies = [];
  const pages = [
    { nodes: [order('#1', 'https://pub-abc.r2.dev/previews/a.jpg', 'https://pub-abc.r2.dev/previews/a.jpg')], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    { nodes: [order('#2', 'https://pub-abc.r2.dev/previews/b.jpg', 'https://pub-abc.r2.dev/previews/gone.jpg', 'https://elsewhere.test/x.jpg')], pageInfo: { hasNextPage: false } }
  ];
  const seenCursors = [];
  const result = await keepOrderedCovers({
    query: async (q, v) => { seenCursors.push(v.after); return { orders: pages.shift() }; },
    head: async (k) => (stored.has(k) ? { size: 1 } : null),
    copy: async (from, to) => { copies.push([from, to]); stored.add(to); }
  });
  assert.deepEqual(seenCursors, [null, 'c1']);
  assert.deepEqual(copies, [['previews/a.jpg', 'orders/a.jpg']]);
  assert.deepEqual(result, { orders: 2, covers: 3, copied: 1, missing: ['#2 previews/gone.jpg'] });
});

test('an order webhook copies its covers at once', async () => {
  const stored = new Set(['previews/a.jpg']);
  const copies = [];
  const payload = {
    name: '#btk-2000',
    line_items: [
      { properties: [{ name: "Child's name", value: 'Emma' }, { name: '_preview_url', value: 'https://pub-abc.r2.dev/previews/a.jpg' }] },
      { properties: [{ name: '_preview_url', value: 'https://pub-abc.r2.dev/previews/gone.jpg' }] },
      { properties: [] },
      { title: 'Gift card' }
    ]
  };
  const done = await keepCoversOfOrder(payload, {
    head: async (k) => (stored.has(k) ? { size: 1 } : null),
    copy: async (from, to) => { copies.push([from, to]); stored.add(to); }
  });
  assert.deepEqual(copies, [['previews/a.jpg', 'orders/a.jpg']]);
  assert.deepEqual(done, { copied: 1, missing: ['previews/gone.jpg'] });
});
