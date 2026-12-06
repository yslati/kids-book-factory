// Keeps a copy of every ordered cover under orders/ in R2. previews/ holds
// every cover ever made; orders/ holds only those that were bought, so they
// can be kept for good (and served at images.booktokids.com/orders/…) even if
// old previews are cleared one day. Run daily by lib/cron/covers.js over the
// last few days of orders; ?all=1 goes through every order once.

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
        if (await head(orderedKey(key))) continue;
        if (!(await head(key))) {
          result.missing.push(order.name + ' ' + key);
          continue;
        }
        await copy(key, orderedKey(key));
        result.copied++;
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  if (result.missing.length) console.warn('[covers] ordered covers missing from R2: ' + result.missing.join(', '));
  return result;
}
