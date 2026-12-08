// Signed links to a book's review page (/review/<order>/<item>?t=<token>).
// The token is "<expiry seconds>.<HMAC>" over the book, keyed by CRON_SECRET,
// so only links the backend handed out (in the order's #orders post) open it.

import { createHmac, timingSafeEqual } from 'node:crypto';

export const REVIEW_LINK_DAYS = 30;

const sign = (orderId, itemId, exp) =>
  createHmac('sha256', String(process.env.CRON_SECRET || '')).update('book-review:' + orderId + ':' + itemId + ':' + exp).digest('base64url');

export function reviewToken(orderId, itemId, { now = Date.now(), days = REVIEW_LINK_DAYS } = {}) {
  const exp = Math.floor(now / 1000) + days * 86400;
  return exp + '.' + sign(orderId, itemId, exp);
}

// True when the token was made for this book and hasn't expired.
export function verifyReviewToken(orderId, itemId, token, { now = Date.now() } = {}) {
  if (!process.env.CRON_SECRET) return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{20,100})$/.exec(String(token || ''));
  if (!m || Number(m[1]) * 1000 < now) return false;
  const sent = Buffer.from(m[2]);
  const expected = Buffer.from(sign(orderId, itemId, m[1]));
  return sent.length === expected.length && timingSafeEqual(sent, expected);
}

export function reviewUrl(book, options) {
  const base = (process.env.BOOK_REVIEW_BASE_URL || 'https://api.booktokids.com').replace(/\/+$/, '');
  return base + '/review/' + book.orderId + '/' + book.itemId + '?t=' + reviewToken(book.orderId, book.itemId, options);
}
