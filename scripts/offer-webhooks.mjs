// Subscribes the factory app to the Shopify events that change the 2nd
// hardcover discounts (lib/hardcover-offer.js): a product added, edited or
// deleted, and the published theme saved or replaced. Shopify signs them
// with the app's client secret; lib/webhooks/shopify.js checks that and
// starts a sync. Run once after the webhook code is deployed (a subscription
// that keeps failing is dropped by Shopify); running again adds only what is
// missing. --list prints the app's subscriptions and changes nothing.
//
//   node --env-file=.env scripts/offer-webhooks.mjs [--list]

import { adminGraphQL } from '../lib/shopify.js';

const URI = process.env.OFFER_WEBHOOK_URL || 'https://api.booktokids.com/shopify-webhook';
const TOPICS = {
  PRODUCTS_CREATE: '',
  PRODUCTS_UPDATE: '',
  PRODUCTS_DELETE: '',
  THEMES_UPDATE: 'role:main',
  THEMES_PUBLISH: ''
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
for (const [topic, filter] of Object.entries(TOPICS)) {
  if (existing.some((s) => s.topic === topic && s.uri === URI)) {
    console.log('kept   ', topic);
    continue;
  }
  const sub = { uri: URI, format: 'JSON', includeFields: ['id'] };
  if (filter) sub.filter = filter;
  const result = (await adminGraphQL(CREATE, { topic, sub })).webhookSubscriptionCreate;
  if (result.userErrors.length) console.error('failed ', topic, result.userErrors.map((e) => e.message).join('; '));
  else console.log('created', topic, result.webhookSubscription.id);
}
