// The Shopify order's own status as its books move: In progress once the
// books are started, Fulfilled with Gelato's tracking once the parcel has
// shipped (Shopify then sends its shipping confirmation, then the carrier's
// out-for-delivery and delivered emails).
//
// The order's fulfillment orders are merchant managed, so the app needs
// read_ and write_merchant_managed_fulfillment_orders.

import { adminGraphQL } from '../shopify.js';

const FULFILLMENT_ORDERS = `
  query BookFulfillmentOrders($id: ID!) {
    order(id: $id) { fulfillmentOrders(first: 10) { nodes {
      id status
      lineItems(first: 50) { nodes { id remainingQuantity lineItem { id } } }
    } } }
  }`;

const REPORT_PROGRESS = `
  mutation BookInProgress($id: ID!) {
    fulfillmentOrderReportProgress(id: $id) { userErrors { field message } }
  }`;

const FULFIL = `
  mutation BookFulfil($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id } userErrors { field message } }
  }`;

const gid = (orderId) => 'gid://shopify/Order/' + orderId;

async function fulfillmentOrders(orderId, query) {
  const data = await query(FULFILLMENT_ORDERS, { id: gid(orderId) });
  return (data && data.order && data.order.fulfillmentOrders.nodes) || [];
}

function refuseOn(errors, what) {
  if (errors && errors.length) throw new Error(what + ': ' + errors.map((e) => e.message).join('; '));
}

// Marks the order's open fulfillment orders In progress; resolves how many.
export async function markInProgress(orderId, { query = adminGraphQL } = {}) {
  const open = (await fulfillmentOrders(orderId, query)).filter((f) => f.status === 'OPEN');
  for (const f of open) {
    const data = await query(REPORT_PROGRESS, { id: f.id });
    refuseOn(data.fulfillmentOrderReportProgress.userErrors, 'shopify-in-progress');
  }
  return open.length;
}

// Shopify's carrier names for Gelato's shipment methods, so Shopify can follow
// the parcel; anything else goes as Gelato's own method name, with its link.
const CARRIERS = [
  [/^ups_/, 'UPS'], [/^usps_/, 'USPS'], [/^fedex_/, 'FedEx'], [/^dhl_express/, 'DHL Express'],
  [/^royal_mail/, 'Royal Mail'], [/^evri_/, 'Evri'], [/^postnl/, 'PostNL'], [/^canada_post/, 'Canada Post'],
  [/^australia_post/, 'Australia Post'], [/^dpd_/, 'DPD'], [/^gls_/, 'GLS'], [/^colissimo/, 'Colissimo']
];

export const SHIPPED = new Set(['shipped', 'in_transit', 'delivered']);

// The tracking of a Gelato order (GET /v4/orders/{id}): { company, numbers,
// urls }, or null until it has shipped (Gelato gives the tracking code while
// the book is still in production, before the label is scanned).
export function trackingOf(gelatoOrder) {
  if (!gelatoOrder || !(gelatoOrder.shippedAt || SHIPPED.has(gelatoOrder.fulfillmentStatus))) return null;
  const s = gelatoOrder.shipment || {};
  const packages = (s.packages || []).filter((p) => p && p.trackingCode);
  if (!packages.length) return null;
  const uid = String(s.shipmentMethodUid || '');
  const known = CARRIERS.find(([re]) => re.test(uid));
  return {
    company: known ? known[1] : String(s.shipmentMethodName || ''),
    numbers: packages.map((p) => String(p.trackingCode)),
    urls: packages.map((p) => String(p.trackingUrl || '')).filter(Boolean)
  };
}

// Fulfils the order's lines made as books ({ lineItemId: quantity }) with the
// tracking, telling the customer; resolves the fulfillment id, or '' when
// nothing was left to fulfil (fulfilled by hand already).
export async function addTracking(orderId, lines, tracking, { query = adminGraphQL } = {}) {
  const left = { ...lines };
  const byOrder = [];
  for (const f of await fulfillmentOrders(orderId, query)) {
    if (f.status !== 'OPEN' && f.status !== 'IN_PROGRESS') continue;
    const items = [];
    for (const li of f.lineItems.nodes) {
      // LineItem has no legacyResourceId; its numeric id ends the gid.
      const lineId = String(li.lineItem.id).split('/').pop();
      const want = left[lineId] || 0;
      const quantity = Math.min(want, li.remainingQuantity);
      if (quantity <= 0) continue;
      items.push({ id: li.id, quantity });
      left[lineId] = want - quantity;
    }
    if (items.length) byOrder.push({ fulfillmentOrderId: f.id, fulfillmentOrderLineItems: items });
  }
  if (!byOrder.length) return '';
  const trackingInfo = { company: tracking.company, numbers: tracking.numbers };
  if (tracking.urls.length) trackingInfo.urls = tracking.urls;
  const data = await query(FULFIL, { fulfillment: { lineItemsByFulfillmentOrder: byOrder, trackingInfo, notifyCustomer: true } });
  refuseOn(data.fulfillmentCreate.userErrors, 'shopify-fulfil');
  return data.fulfillmentCreate.fulfillment.id;
}
