// #orders: each new order as a production sheet in JSON, one forum post per
// order with one message per book (DISCORD_WEBHOOK_ORDERS). Unlike the other feeds it carries the
// child's name, age and photo, since that is what the book is printed from;
// keep the channel private.

import { adminGraphQL, shopifyConfigured } from './shopify.js';
import { postToDiscord } from './discord.js';

// Every book is printed at one size and length.
const PRINT = { width_mm: 200, height_mm: 200, total_pages: 32 };
// Line item properties that describe the story rather than the child.
const DETAIL_KEYS = ['Occasion', 'Story world', 'Story idea'];
// Discord's limit on a message's content.
const MAX_CONTENT = 2000;

const PRODUCTS = `
  query OrderProducts($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Product { legacyResourceId productType description onlineStoreUrl } }
  }`;

// { [productId]: { type, description, url } } for the order's books; empty when
// Shopify can't be asked, so the post still goes out without them.
export async function productDetails(ids, query = adminGraphQL) {
  const unique = [...new Set(ids.map(String).filter((id) => /^\d{1,20}$/.test(id)))];
  if (!unique.length || (query === adminGraphQL && !shopifyConfigured())) return {};
  try {
    const data = await query(PRODUCTS, { ids: unique.map((id) => 'gid://shopify/Product/' + id) });
    const out = {};
    for (const node of (data && data.nodes) || []) {
      if (node && node.legacyResourceId) out[node.legacyResourceId] = { type: node.productType || '', description: node.description || '', url: node.onlineStoreUrl || '' };
    }
    return out;
  } catch (e) {
    console.error('[order-feed] product details failed:', (e && e.message) || e);
    return {};
  }
}

function properties(item) {
  const out = {};
  for (const p of item.properties || []) {
    if (p && p.name) out[p.name] = String(p.value == null ? '' : p.value).trim();
  }
  return out;
}

// "boy" / "girl" from the product type's audience ("… > Boys > Ages 6-8").
function gender(props, type) {
  if (props.Gender) return props.Gender.toLowerCase();
  const parts = String(type || '').split('>').map((s) => s.trim().toLowerCase());
  if (parts.includes('boys')) return 'boy';
  if (parts.includes('girls')) return 'girl';
  return '';
}

// The order as the print sheet: one item per book, so a line item with
// quantity 2 is listed twice.
export function orderSheet(order, products = {}) {
  const items = [];
  for (const line of order.line_items || []) {
    const props = properties(line);
    const product = products[String(line.product_id)] || {};
    const age = Number.parseInt(props.Age, 10);
    const sheet = {
      product_title: line.title || '',
      product_url: product.url || '',
      product_description: product.description || '',
      child_name: props["Child's name"] || '',
      child_age: Number.isFinite(age) ? age : null,
      child_gender: gender(props, product.type),
      language: props.Language || '',
      binding: line.variant_title || '',
      ...PRINT,
      personalization_details: DETAIL_KEYS.filter((k) => props[k]).map((k) => k + ': ' + props[k]).join('\n'),
      customer_notes: [props['Extra details'], order.note].filter(Boolean).join('\n'),
      dedication: props.Dedication || '',
      assets: {
        child_photo: props._photo_url || '',
        front_cover: props._preview_url || '',
        interior_reference: ''
      }
    };
    const copies = Math.max(1, Number(line.quantity) || 1);
    for (let i = 0; i < copies; i++) items.push(sheet);
  }
  return {
    order_number: String(order.name || order.id || '').replace(/^#/, '').toUpperCase(),
    items: items.map((sheet, i) => ({ item_id: String(i + 1).padStart(2, '0'), ...sheet }))
  };
}

const block = (value) => '```json\n' + JSON.stringify(value, null, 2) + '\n```';

// One message per book, each with the order number; a description too long
// for Discord's limit is cut.
export function sheetMessages(sheet) {
  return sheet.items.map((item) => {
    let text = block({ order_number: sheet.order_number, items: [item] });
    const over = text.length - MAX_CONTENT;
    if (over > 0) {
      const description = item.product_description.slice(0, Math.max(0, item.product_description.length - over - 1)) + '…';
      text = block({ order_number: sheet.order_number, items: [{ ...item, product_description: description }] });
    }
    return text;
  });
}

// Posts a Shopify order payload to #orders, in the forum post named after it.
export async function postOrderSheet(order, { details = productDetails, post = postToDiscord } = {}) {
  const products = await details((order.line_items || []).map((line) => line.product_id));
  const sheet = orderSheet(order, products);
  const thread = { key: String(order.id), name: sheet.order_number };
  for (const content of sheetMessages(sheet)) await post('orders', { content, thread });
}
