// Keeps a copy of every ordered cover under orders/ in R2. previews/ holds
// every cover ever made; orders/ holds only those that were bought, so they
// can be kept for good (and served at images.booktokids.com/orders/…) even if
// old previews are cleared one day. The order webhook copies an order's covers
// as it arrives (keepCoversOfOrder); the daily cron (lib/cron/daily.js) goes over
// the last week's orders in case one was missed, and ?all=1 over every order.

import { adminGraphQL } from './shopify.js';
import { copyObject, headObject } from './r2.js';
import { COVER_KEY } from './cover-store.js';

export const ORDERS_PREFIX = 'orders/';
const PAGE = 50;

const ORDERS = `
  query OrderedCovers($q: String, $after: String) {
    orders(first: ${PAGE}, after: $after, query: $q, sortKey: CREATED_AT) {
      nodes { name lineItems(first: 50) { nodes { customAttributes { key value } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`;

// The R2 key (previews/…) of a cover URL this backend handed out, or ''.
// Covers live at <bucket URL>/previews/…, images.booktokids.com/previews/…, or
// /api/cover?key=previews/… while R2 was down.
export function coverKey(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return ''; }
  if (u.protocol !== 'https:') return '';
  const key = u.pathname === '/api/cover' ? u.searchParams.get('key') || '' : u.pathname.replace(/^\/+/, '');
  return COVER_KEY.test(key) ? key : '';
}

export function orderedKey(key) {
  return ORDERS_PREFIX + key.slice('previews/'.length);
}

export function orderQuery({ all = false, days = 7, now = new Date() } = {}) {
  if (all) return null;
  const since = new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
  return 'created_at:>=' + since;
}

// Copies one cover to orders/ unless it is there. 'copied', 'kept' or 'missing'.
async function keepCover(key, { head, copy }) {
  if (await head(orderedKey(key))) return 'kept';
  if (!(await head(key))) return 'missing';
  await copy(key, orderedKey(key));
  return 'copied';
}

// The covers of an orders/create webhook payload (line_items[].properties).
export async function keepCoversOfOrder(payload, { head = headObject, copy = copyObject } = {}) {
  const keys = new Set();
  for (const item of (payload && payload.line_items) || []) {
    const prop = (item.properties || []).find((p) => p && p.name === '_preview_url');
    const key = coverKey(prop && prop.value);
    if (key) keys.add(key);
  }
  const done = { copied: 0, missing: [] };
  for (const key of keys) {
    const outcome = await keepCover(key, { head, copy });
    if (outcome === 'copied') done.copied++;
    if (outcome === 'missing') done.missing.push(key);
  }
  if (done.missing.length) console.warn('[covers] order ' + ((payload && payload.name) || '') + ': covers missing from R2: ' + done.missing.join(', '));
  return done;
}

// Copies the covers of the matching orders that orders/ lacks.
// { orders, covers, copied, missing } where missing lists covers absent from previews/.
export async function keepOrderedCovers({ all = false, days = 7, now = new Date(), query = adminGraphQL, head = headObject, copy = copyObject } = {}) {
  const result = { orders: 0, covers: 0, copied: 0, missing: [] };
  const seen = new Set();
  let after = null;
  do {
    const data = await query(ORDERS, { q: orderQuery({ all, days, now }), after });
    const page = (data && data.orders) || { nodes: [], pageInfo: {} };
    for (const order of page.nodes) {
      result.orders++;
      for (const item of order.lineItems.nodes) {
        const attr = item.customAttributes.find((a) => a.key === '_preview_url');
        const key = coverKey(attr && attr.value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.covers++;
        const outcome = await keepCover(key, { head, copy });
        if (outcome === 'copied') result.copied++;
        if (outcome === 'missing') result.missing.push(order.name + ' ' + key);
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  if (result.missing.length) console.warn('[covers] ordered covers missing from R2: ' + result.missing.join(', '));
  return result;
}
