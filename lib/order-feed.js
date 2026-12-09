// #orders: each new order as a production sheet in JSON, one forum post per
// order: first the customer and shipping address, then one message per book
// (DISCORD_WEBHOOK_ORDERS). Unlike the other feeds it carries the
// child's name, age and photo, since that is what the book is printed from;
// keep the channel private, as it also has the buyer's contact details.

import { adminGraphQL, shopifyConfigured } from './shopify.js';
import { customerAdminUrl, orderAdminUrl, postToDiscord } from './discord.js';
import { customerOrderCount } from './shopify-order.js';
import { readPreviewRecord } from './preview-record.js';
import { publicUrl } from './r2.js';
import { getRedis } from './redis.js';

// Every book is printed at one size and length.
const PRINT = { width_mm: 200, height_mm: 200, total_pages: 32 };
// Line item properties that describe the story rather than the child.
const DETAIL_KEYS = ['Occasion', 'Story world', 'Story idea'];
// Discord's limit on a message's content.
const MAX_CONTENT = 2000;

const PRODUCTS = `
  query OrderProducts($ids: [ID!]!) {
    nodes(ids: $ids) { ... on Product { legacyResourceId productType description onlineStoreUrl
      media(first: 2, sortKey: POSITION) { nodes { ... on MediaImage { image { url } } } }
    } }
  }`;

// { [productId]: { type, description, url, interior } }, interior being the
// listing's second image (the inside spread) for the order's books; empty when
// Shopify can't be asked, so the post still goes out without them.
export async function productDetails(ids, query = adminGraphQL) {
  const unique = [...new Set(ids.map(String).filter((id) => /^\d{1,20}$/.test(id)))];
  if (!unique.length || (query === adminGraphQL && !shopifyConfigured())) return {};
  try {
    const data = await query(PRODUCTS, { ids: unique.map((id) => 'gid://shopify/Product/' + id) });
    const out = {};
    for (const node of (data && data.nodes) || []) {
      if (node && node.legacyResourceId) out[node.legacyResourceId] = { type: node.productType || '', description: node.description || '', url: node.onlineStoreUrl || '', interior: interiorImage(node) };
    }
    return out;
  } catch (e) {
    console.error('[order-feed] product details failed:', (e && e.message) || e);
    return {};
  }
}

function interiorImage(node) {
  const second = node.media && node.media.nodes && node.media.nodes[1];
  return (second && second.image && second.image.url) || '';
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

// The photo a cover was made from, from the cover's own record (never the
// browser); '' when there is none.
// Covers made outside the storefront (/btk share) have no record.
export async function previewPhoto(generationId, read = (id) => readPreviewRecord(getRedis(), id)) {
  const record = await read(generationId).catch(() => null);
  const key = String((record && record.photoKey) || '');
  return key.startsWith('photos/') ? publicUrl(key) : '';
}

// The order with _photo_url filled in on line items that lack it (a cover
// reopened from the device's recent list or a shared link carries no photo),
// looked up by the line's _generation_id.
export async function withPhotos(order, { photo = previewPhoto } = {}) {
  const lines = await Promise.all((order.line_items || []).map(async (line) => {
    const props = properties(line);
    if (props._photo_url || !props._generation_id) return line;
    const url = await photo(props._generation_id);
    if (!url) return line;
    const rest = (line.properties || []).filter((p) => !p || (p.name !== '_photo_url' && p.name !== '_photo_key'));
    return { ...line, properties: [...rest, { name: '_photo_url', value: url }] };
  }));
  return { ...order, line_items: lines };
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
        interior_reference: product.interior || ''
      }
    };
    const copies = Math.max(1, Number(line.quantity) || 1);
    for (let i = 0; i < copies; i++) items.push(sheet);
  }
  return {
    order_number: orderNumber(order),
    items: items.map((sheet, i) => ({ item_id: String(i + 1).padStart(2, '0'), ...sheet }))
  };
}

export const orderNumber = (order) => String(order.name || order.id || '').replace(/^#/, '').toUpperCase();

// Who ordered and where it ships, with links to the order and customer in the
// Shopify admin. `orders` is the customer's order count, this one included.
export function customerSheet(order, orders = null) {
  const customer = order.customer || {};
  const address = order.shipping_address || {};
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ');
  return {
    order_number: orderNumber(order),
    shopify_order: orderAdminUrl(order.id),
    customer: {
      name: name || (order.billing_address && order.billing_address.name) || '',
      email: order.email || order.contact_email || customer.email || '',
      phone: order.phone || customer.phone || '',
      orders,
      shopify_customer: customerAdminUrl(customer.id)
    },
    shipping_address: {
      name: address.name || [address.first_name, address.last_name].filter(Boolean).join(' '),
      company: address.company || '',
      address1: address.address1 || '',
      address2: address.address2 || '',
      city: address.city || '',
      province: address.province_code || address.province || '',
      zip: address.zip || '',
      country: address.country || '',
      phone: address.phone || ''
    }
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
export async function postOrderSheet(order, { details = productDetails, orderCount = customerOrderCount, post = postToDiscord, photos = withPhotos } = {}) {
  order = await photos(order);
  const customer = order.customer || {};
  const [products, orders] = await Promise.all([
    details((order.line_items || []).map((line) => line.product_id)),
    typeof customer.orders_count === 'number' ? customer.orders_count : orderCount(customer.id)
  ]);
  const sheet = orderSheet(order, products);
  const thread = { key: String(order.id), name: sheet.order_number };
  await post('orders', { content: block(customerSheet(order, orders)), thread });
  for (const content of sheetMessages(sheet)) await post('orders', { content, thread });
}
