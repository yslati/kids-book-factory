// Gelato's API for the print run (dashboard.gelato.com/docs): the cover layout
// of a photo-book product, and the order once a book is approved.
//
// Env: GELATO_API_KEY; GELATO_PRODUCT_HARDCOVER / GELATO_PRODUCT_SOFTCOVER
// (to use other photo books than PRODUCTS); GELATO_PAGE_COUNT (the
// pageCount Gelato expects for 32 story pages, 32 unless set);
// GELATO_ORDER_TYPE ('draft' unless set to 'order': a draft waits in the
// Gelato dashboard until it is submitted there); GELATO_CURRENCY (USD).

const PRODUCT_API = 'https://product.gelatoapis.com/v3';
const ORDER_API = 'https://order.gelatoapis.com/v4';
const TIMEOUT_MS = 20000;

export function gelatoConfigured() {
  return Boolean(process.env.GELATO_API_KEY);
}

// The photo books from Gelato's templates; env overrides them.
export const PRODUCTS = {
  hardcover: 'photobooks-hardcover_pf_200x200-mm-8x8-inch_pt_170-gsm-65lb-coated-silk_cl_4-4_ccl_4-4_bt_glued-left_ct_matt-lamination_prt_1-0_cpt_130-gsm-65-lb-cover-coated-silk_ver',
  softcover: 'photobooks-softcover_pf_200x200-mm-8x8-inch_pt_170-gsm-65lb-coated-silk_cl_4-4_ccl_4-4_bt_glued-left_ct_matt-lamination_prt_1-0_cpt_250-gsm-100-lb-cover-coated-silk_ver'
};

export function productUid(binding) {
  if (binding === 'hardcover') return process.env.GELATO_PRODUCT_HARDCOVER || PRODUCTS.hardcover;
  if (binding === 'softcover') return process.env.GELATO_PRODUCT_SOFTCOVER || PRODUCTS.softcover;
  return '';
}

export function pageCount() {
  return Number.parseInt(process.env.GELATO_PAGE_COUNT, 10) || 32;
}

async function call(url, init = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    ...init,
    headers: { 'X-API-KEY': process.env.GELATO_API_KEY, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (!res.ok) {
    const detail = json ? [json.message, ...(json.details || []).map((d) => d.reference + ': ' + d.message)].filter(Boolean).join('; ') : text;
    const err = new Error('gelato-' + res.status + (detail ? ': ' + String(detail).slice(0, 300) : ''));
    err.status = res.status;
    throw err;
  }
  return json;
}

// The cover-dimensions response for the binding's product (mm).
export async function coverDimensions(binding, { fetchImpl = fetch } = {}) {
  if (!gelatoConfigured()) throw new Error('gelato-not-configured: GELATO_API_KEY');
  const uid = productUid(binding);
  if (!uid) throw new Error('gelato-not-configured: no productUid for ' + (binding || 'unknown binding'));
  return call(PRODUCT_API + '/products/' + encodeURIComponent(uid) + '/cover-dimensions?pageCount=' + pageCount(), {}, fetchImpl);
}

// The Gelato order body for a Shopify order's approved books.
// books: [{ itemId, binding, pdfUrl }], order: the stored order details;
// shipmentMethodUid: Gelato's method, else its cheapest standard one.
export function orderBody(order, books, shipmentMethodUid = '') {
  const a = order.shipping || {};
  const [first, ...rest] = String(a.name || '').trim().split(/\s+/);
  return {
    orderType: process.env.GELATO_ORDER_TYPE === 'order' ? 'order' : 'draft',
    orderReferenceId: order.number,
    customerReferenceId: String(order.customerId || order.email || order.number),
    currency: process.env.GELATO_CURRENCY || 'USD',
    items: books.map((b) => ({
      itemReferenceId: order.number + '-' + b.itemId,
      productUid: productUid(b.binding),
      pageCount: pageCount(),
      files: [{ type: 'default', url: b.pdfUrl }],
      quantity: 1
    })),
    shippingAddress: {
      firstName: a.firstName || first || '',
      lastName: a.lastName || rest.join(' ') || '',
      companyName: a.company || '',
      addressLine1: a.address1 || '',
      addressLine2: a.address2 || '',
      city: a.city || '',
      state: a.provinceCode || '',
      postCode: a.zip || '',
      country: a.countryCode || '',
      email: order.email || '',
      phone: a.phone || order.phone || ''
    },
    metadata: [{ key: 'shopifyOrder', value: order.number }],
    ...(shipmentMethodUid ? { shipmentMethodUid } : {})
  };
}

// The cheapest express method Gelato quotes for these books to this address
// ('' when it has none), for buyers who paid for express delivery.
export async function expressMethod(order, books, { fetchImpl = fetch } = {}) {
  const body = orderBody(order, books);
  const quote = await call(ORDER_API + '/orders:quote', {
    method: 'POST',
    body: JSON.stringify({
      orderReferenceId: body.orderReferenceId,
      customerReferenceId: body.customerReferenceId,
      currency: body.currency,
      allowMultipleQuotes: false,
      recipient: body.shippingAddress,
      products: body.items.map(({ itemReferenceId, productUid: uid, pageCount: pages, quantity }) => ({ itemReferenceId, productUid: uid, pageCount: pages, quantity }))
    })
  }, fetchImpl);
  const methods = ((quote && quote.quotes) || []).flatMap((q) => q.shipmentMethods || []).filter((m) => m.type === 'express');
  methods.sort((a, b) => a.price - b.price);
  return methods.length ? String(methods[0].shipmentMethodUid) : '';
}

// The most orders one search returns (50 unless asked for more).
const SEARCH_MAX = 100;

// The fulfillment status of each Gelato order by id, SEARCH_MAX orders a
// request. An order the search doesn't return has no entry.
export async function orderStatuses(ids, { fetchImpl = fetch } = {}) {
  if (!gelatoConfigured()) throw new Error('gelato-not-configured: GELATO_API_KEY');
  const statuses = {};
  for (let i = 0; i < ids.length; i += SEARCH_MAX) {
    const body = JSON.stringify({ ids: ids.slice(i, i + SEARCH_MAX), limit: SEARCH_MAX });
    const { orders } = await call(ORDER_API + '/orders:search', { method: 'POST', body }, fetchImpl);
    for (const o of orders) statuses[o.id] = o.fulfillmentStatus;
  }
  return statuses;
}

// A Gelato order as GET /v4/orders/{id} gives it (its shipment holds the
// packages' tracking codes once labelled).
export async function getOrder(id, { fetchImpl = fetch } = {}) {
  if (!gelatoConfigured()) throw new Error('gelato-not-configured: GELATO_API_KEY');
  return call(ORDER_API + '/orders/' + encodeURIComponent(id), {}, fetchImpl);
}

// Creates the order, by express when the buyer paid for it; resolves
// { id, orderType, shipmentMethodUid }.
export async function createOrder(order, books, { fetchImpl = fetch } = {}) {
  if (!gelatoConfigured()) throw new Error('gelato-not-configured: GELATO_API_KEY');
  const method = order.express ? await expressMethod(order, books, { fetchImpl }) : '';
  const body = orderBody(order, books, method);
  if (body.items.some((i) => !i.productUid)) throw new Error('gelato-not-configured: productUid missing for a binding');
  const json = await call(ORDER_API + '/orders', { method: 'POST', body: JSON.stringify(body) }, fetchImpl);
  return { id: String((json && json.id) || ''), orderType: String((json && json.orderType) || body.orderType), shipmentMethodUid: method };
}

// Deletes a draft order; Gelato refuses an order that is no longer a draft.
export async function deleteDraft(id, { fetchImpl = fetch } = {}) {
  if (!gelatoConfigured()) throw new Error('gelato-not-configured: GELATO_API_KEY');
  await call(ORDER_API + '/orders/' + encodeURIComponent(id), { method: 'DELETE' }, fetchImpl);
}
