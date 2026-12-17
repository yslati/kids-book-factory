// Subscribes the factory app to the Shopify events it acts on: a product
// added, edited or deleted and the published theme saved or replaced (the 2nd
// hardcover discounts, lib/hardcover-offer.js), and an order fulfilled, its
// parcel moving or the order cancelled (the #orders tags, lib/order-tags.js).
// Shopify signs them with the app's client secret; lib/webhooks/shopify.js
// checks that. Run once after the webhook code is deployed (a subscription
// that keeps failing is dropped by Shopify); running again adds only what is
// missing. --list prints the app's subscriptions and changes nothing.
//
//   node --env-file=.env scripts/shopify-webhooks.mjs [--list]

import { adminGraphQL } from '../lib/shopify.js';

const URI = process.env.OFFER_WEBHOOK_URL || 'https://api.booktokids.com/shopify-webhook';
// Topic → [filter, the payload fields sent].
const TOPICS = {
  PRODUCTS_CREATE: ['', ['id']],
  PRODUCTS_UPDATE: ['', ['id']],
  PRODUCTS_DELETE: ['', ['id']],
  THEMES_UPDATE: ['role:main', ['id']],
  THEMES_PUBLISH: ['', ['id']],
  FULFILLMENTS_CREATE: ['', ['order_id']],
  FULFILLMENTS_UPDATE: ['', ['order_id']],
  FULFILLMENT_EVENTS_CREATE: ['', ['order_id']],
  ORDERS_CANCELLED: ['', ['id']]
};

const LIST = `query { webhookSubscriptions(first: 100) { nodes { id topic uri filter } } }`;
const CREATE = `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { webhookSubscription { id topic } userErrors { field message } }
}`;

const existing = (await adminGraphQL(LIST)).webhookSubscriptions.nodes;
if (process.argv.includes('--list')) {
  for (const s of existing) console.log(s.topic, s.uri, s.filter || '');
  process.exit(0);
}
for (const [topic, [filter, fields]] of Object.entries(TOPICS)) {
  if (existing.some((s) => s.topic === topic && s.uri === URI)) {
    console.log('kept   ', topic);
    continue;
  }
  const sub = { uri: URI, format: 'JSON', includeFields: fields };
  if (filter) sub.filter = filter;
  const result = (await adminGraphQL(CREATE, { topic, sub })).webhookSubscriptionCreate;
  if (result.userErrors.length) console.error('failed ', topic, result.userErrors.map((e) => e.message).join('; '));
  else console.log('created', topic, result.webhookSubscription.id);
}
