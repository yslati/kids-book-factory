// Thank-you codes for reviews with a photo (5%) or a video (15%): one
// single-use Shopify discount code per review, valid CODE_DAYS, on any book,
// not combined with other discounts. Tied to the reviewer's Shopify customer
// when their email has one; otherwise anyone can use it, still once.
// Needs the app scope write_discounts (lib/shopify.js).

import { randomInt } from 'node:crypto';
import { adminGraphQL } from './shopify.js';

export const CODE_DAYS = 183;
export const REWARDS = {
  photo: { percent: 5, label: 'photo' },
  video: { percent: 15, label: 'video' }
};

// No 0/O or 1/I, so a code read aloud or copied by hand still works.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newCode(kind, pick = randomInt) {
  let tail = '';
  for (let i = 0; i < 6; i++) tail += ALPHABET[pick(ALPHABET.length)];
  return 'THANKS' + REWARDS[kind].percent + '-' + tail;
}

const CREATE = `
  mutation ReviewCode($d: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $d) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

export function discountInput({ code, kind, reviewId, customerId = '', now = new Date() }) {
  const ends = new Date(now.getTime() + CODE_DAYS * 24 * 3600 * 1000);
  return {
    title: 'Review thank-you ' + REWARDS[kind].percent + '% (' + REWARDS[kind].label + ') · Judge.me review ' + reviewId,
    code,
    startsAt: now.toISOString(),
    endsAt: ends.toISOString(),
    context: customerId ? { customers: { add: ['gid://shopify/Customer/' + customerId] } } : { all: 'ALL' },
    customerGets: { value: { percentage: REWARDS[kind].percent / 100 }, items: { all: true } },
    appliesOncePerCustomer: true,
    usageLimit: 1,
    tags: ['review-thanks']
  };
}

// Creates the code in Shopify: { code, endsAt, tied } or throws with Shopify's message.
export async function createReviewCode({ kind, reviewId, customerId = '', now = new Date(), query = adminGraphQL, pick = randomInt }) {
  if (!REWARDS[kind]) throw new Error('Unknown reward ' + kind);
  for (let attempt = 0; attempt < 3; attempt++) {
    const input = discountInput({ code: newCode(kind, pick), kind, reviewId, customerId, now });
    const data = await query(CREATE, { d: input });
    const result = (data && data.discountCodeBasicCreate) || {};
    const errors = result.userErrors || [];
    if (!errors.length && result.codeDiscountNode) return { code: input.code, endsAt: input.endsAt, tied: Boolean(customerId) };
    // A taken code is the one error worth another try.
    if (!errors.some((e) => /code/i.test(String(e.field)) && /taken|unique|exists/i.test(e.message))) {
      throw new Error(errors.map((e) => e.message).join('; ') || 'Shopify did not create the code');
    }
  }
  throw new Error('No free code after 3 tries');
}
