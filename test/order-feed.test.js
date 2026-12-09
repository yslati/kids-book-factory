// #orders print sheets built from Shopify order payloads.

import test from 'node:test';
import assert from 'node:assert/strict';
import { customerSheet, orderSheet, postOrderSheet, previewPhoto, productDetails, sheetMessages, withPhotos } from '../lib/order-feed.js';

const ORDER = {
  id: 6812345678901,
  name: '#btk-1054',
  note: 'Gift wrap please',
  line_items: [{
    product_id: 15440580772090,
    title: 'The Little Bakery: Personalized Baking Book for Girls',
    variant_title: 'Softcover',
    quantity: 1,
    properties: [
      { name: "Child's name", value: 'Naomi' },
      { name: 'Age', value: '3' },
      { name: 'Language', value: 'English' },
      { name: 'Occasion', value: 'The holidays' },
      { name: 'Extra details', value: 'Loves baking with her momma' },
      { name: '_photo_url', value: 'https://r2.example/photos/naomi.jpg' },
      { name: '_preview_url', value: 'https://r2.example/previews/naomi.jpg' }
    ]
  }]
};
const PRODUCTS = { 15440580772090: { type: 'Personalized Books > Careers > Girls > Ages 2-6', description: 'A little bakery.', url: 'https://booktokids.com/products/the-little-bakery', interior: 'https://cdn.example/bakery-interior.png' } };

test('an order becomes the print sheet', () => {
  assert.deepEqual(orderSheet(ORDER, PRODUCTS), {
    order_number: 'BTK-1054',
    items: [{
      item_id: '01',
      product_title: 'The Little Bakery: Personalized Baking Book for Girls',
      product_url: 'https://booktokids.com/products/the-little-bakery',
      product_description: 'A little bakery.',
      child_name: 'Naomi',
      child_age: 3,
      child_gender: 'girl',
      language: 'English',
      binding: 'Softcover',
      width_mm: 200,
      height_mm: 200,
      total_pages: 32,
      personalization_details: 'Occasion: The holidays',
      customer_notes: 'Loves baking with her momma\nGift wrap please',
      dedication: '',
      assets: { child_photo: 'https://r2.example/photos/naomi.jpg', front_cover: 'https://r2.example/previews/naomi.jpg', interior_reference: 'https://cdn.example/bakery-interior.png' }
    }]
  });
});

test('each copy is its own item; missing fields stay empty', () => {
  const sheet = orderSheet({ name: '#btk-1', line_items: [{ title: 'A', quantity: 2 }, { title: 'B' }] });
  assert.deepEqual(sheet.items.map((i) => [i.item_id, i.product_title]), [['01', 'A'], ['02', 'A'], ['03', 'B']]);
  assert.equal(sheet.items[0].child_age, null);
  assert.equal(sheet.items[0].child_gender, '');
});

test('one message per book, each with the order number and under 2000 characters', () => {
  const long = { ...PRODUCTS[15440580772090], description: 'x'.repeat(3000) };
  const order = { ...ORDER, line_items: [ORDER.line_items[0], ORDER.line_items[0]] };
  const messages = sheetMessages(orderSheet(order, { 15440580772090: long }));
  assert.equal(messages.length, 2);
  messages.forEach((m, i) => {
    assert.ok(m.length <= 2000);
    const sent = JSON.parse(m.slice(8, -4));
    assert.equal(sent.order_number, 'BTK-1054');
    assert.deepEqual(sent.items.map((item) => item.item_id), [String(i + 1).padStart(2, '0')]);
  });
});

test('the customer message: buyer, order count, shipping address and admin links', () => {
  process.env.SHOPIFY_SHOP = 'shop-x.myshopify.com';
  const order = {
    ...ORDER,
    email: 'parent@example.com',
    customer: { id: 31427367502074, first_name: 'Cindy', last_name: 'Zink' },
    shipping_address: { name: 'Dylan Zink', address1: '13 Main Dr', city: 'Nashua', province_code: 'NH', zip: '03060', country: 'United States' }
  };
  assert.deepEqual(customerSheet(order, 1), {
    order_number: 'BTK-1054',
    shopify_order: 'https://admin.shopify.com/store/shop-x/orders/6812345678901',
    customer: { name: 'Cindy Zink', email: 'parent@example.com', phone: '', orders: 1, shopify_customer: 'https://admin.shopify.com/store/shop-x/customers/31427367502074' },
    shipping_address: { name: 'Dylan Zink', company: '', address1: '13 Main Dr', address2: '', city: 'Nashua', province: 'NH', zip: '03060', country: 'United States', phone: '' }
  });
});

test('posts the customer, then each book, into the order\'s forum post', async () => {
  const posts = [];
  await postOrderSheet(ORDER, { details: async () => PRODUCTS, orderCount: async () => 2, post: async (channel, msg) => posts.push([channel, msg]) });
  assert.equal(posts.length, 2);
  for (const [channel, msg] of posts) {
    assert.equal(channel, 'orders');
    assert.deepEqual(msg.thread, { key: '6812345678901', name: 'BTK-1054' });
    assert.ok(msg.content.startsWith('```json\n{'));
  }
  assert.equal(JSON.parse(posts[0][1].content.slice(8, -4)).customer.orders, 2);
  assert.equal(JSON.parse(posts[1][1].content.slice(8, -4)).items[0].item_id, '01');
});

test('product details: by id, empty when Shopify fails', async () => {
  const ok = await productDetails([1, 1, 'x'], async (_q, vars) => {
    assert.deepEqual(vars.ids, ['gid://shopify/Product/1']);
    return { nodes: [{ legacyResourceId: '1', productType: 'T', description: 'D', onlineStoreUrl: 'U', media: { nodes: [{ image: { url: 'C' } }, { image: { url: 'I' } }] } }] };
  });
  assert.deepEqual(ok, { 1: { type: 'T', description: 'D', url: 'U', interior: 'I' } });
  assert.deepEqual(await productDetails([1], async () => { throw new Error('down'); }), {});
});

test('a line without a photo link gets it from its cover record', async () => {
  const order = { line_items: [
    { properties: [{ name: '_photo_key', value: '' }, { name: '_generation_id', value: 'g1' }] },
    { properties: [{ name: '_photo_url', value: 'https://x/photos/a.jpg' }, { name: '_generation_id', value: 'g2' }] },
    { properties: [{ name: '_generation_id', value: 'g3' }] }
  ] };
  const asked = [];
  const out = await withPhotos(order, { photo: async (id) => { asked.push(id); return id === 'g1' ? 'https://b/photos/dean.jpg' : ''; } });
  assert.deepEqual(asked, ['g1', 'g3']);
  assert.equal(orderSheet(out).items[0].assets.child_photo, 'https://b/photos/dean.jpg');
  assert.equal(orderSheet(out).items[1].assets.child_photo, 'https://x/photos/a.jpg');
  assert.equal(orderSheet(out).items[2].assets.child_photo, '');
  assert.ok(!out.line_items[0].properties.some((p) => p.name === '_photo_key'));
});

test('previewPhoto is empty when the cover has no record or photo', async () => {
  assert.equal(await previewPhoto('g1', async () => null), '');
  assert.equal(await previewPhoto('g1', async () => ({})), '');
  assert.equal(await previewPhoto('g1', async () => { throw new Error('down'); }), '');
  assert.equal(await previewPhoto('g1', async () => ({ photoKey: 'covers/x.jpg' })), '');
  assert.match(await previewPhoto('g1', async () => ({ photoKey: 'photos/x.jpg' })), /photos\/x\.jpg$/);
});
