import { test } from 'node:test';
import assert from 'node:assert/strict';

const { offerFromSettings, offerTitle, variantGroups, syncHardcoverOffer, TAG } = await import('../lib/hardcover-offer.js');

const head = '/*\n * comment\n */\n';
const settings = (current) => head + JSON.stringify({ current });
const variant = (n) => 'gid://shopify/ProductVariant/' + n;

test('the offer settings follow the theme, with the schema defaults', () => {
  assert.deepEqual(offerFromSettings(settings({ sb_enabled: true })), { on: true, percent: 15, headline: 'One more story to treasure' });
  assert.deepEqual(offerFromSettings(settings({ sb_enabled: true, sb_percent: 20, sb_headline: ' Spring magic ' })), { on: true, percent: 20, headline: 'Spring magic' });
  assert.equal(offerFromSettings(settings({ sb_enabled: true, sb_percent: 0 })).percent, 15);
  assert.equal(offerFromSettings(settings({})).on, false);
  assert.equal(offerFromSettings('not json').on, false);
  const offer = { headline: 'One more story to treasure', percent: 15 };
  assert.equal(offerTitle(offer), 'One more story to treasure: 2nd hardcover 15% off');
  assert.equal(offerTitle(offer, 1), 'One more story to treasure: 15% off the 2nd hardcover');
  assert.equal(new Set([0, 1, 2, 3, 4].map((i) => offerTitle(offer, i))).size, 5, 'titles stay unique');
});

test('hardcovers are split evenly into groups of at most 100', () => {
  const ids = Array.from({ length: 230 }, (_, i) => variant(1000 - i));
  const groups = variantGroups(ids);
  assert.deepEqual(groups.map((g) => g.length), [77, 77, 76]);
  assert.equal(groups[0][0], variant(771), 'in id order');
  assert.deepEqual(variantGroups([variant(2), variant(1)]), [[variant(1), variant(2)]]);
  assert.deepEqual(variantGroups(Array.from({ length: 115 }, (_, i) => variant(i))).map((g) => g.length), [58, 57]);
});

function fakeShop({ on = true, hardcovers = 115, discounts = [] } = {}) {
  const calls = [];
  const state = { discounts: new Map(discounts.map((d) => [d.id, d])), next: 900 + discounts.length * 10 };
  const products = Array.from({ length: hardcovers }, (_, i) => ({
    collections: { nodes: i === 0 ? [] : [{ id: 'c1' }] },
    variants: { nodes: [
      { id: variant(i * 2 + 2), selectedOptions: [{ name: 'Cover', value: 'Hardcover' }] },
      { id: variant(i * 2 + 3), selectedOptions: [{ name: 'Cover', value: 'Softcover' }] }
    ] }
  }));
  const edit = (held, items) => held.filter((v) => !(items.productVariantsToRemove || []).includes(v)).concat(items.productVariantsToAdd.filter((v) => !held.includes(v)));
  const apply = (d, input) => {
    d.variants = edit(d.variants, input.customerGets.items.products);
    d.buys = edit(d.buys, input.customerBuys.items.products);
    d.collections = [];
    d.markets = input.context.markets.add;
    d.title = input.title;
    d.percent = input.customerGets.value.discountOnQuantity.effect.percentage;
  };
  async function query(q, vars = {}) {
    const name = (q.match(/(?:query|mutation)\s*(\w*)[\s\S]*?\{\s*(\w+)/) || [])[2];
    calls.push(name);
    if (name === 'themes') return { themes: { nodes: [{ files: { nodes: [{ body: { content: settings({ sb_enabled: on }) } }] } }] } };
    if (name === 'products') {
      const start = Number(vars.after || 0);
      return { products: { nodes: products.slice(start, start + 100), pageInfo: { hasNextPage: start + 100 < products.length, endCursor: String(start + 100) } } };
    }
    if (name === 'markets') return { markets: { nodes: [
      { id: 'm-us', name: 'United States', status: 'ACTIVE' },
      { id: 'm-pair', name: 'Eurozone – 2 hardcovers ship free', status: 'ACTIVE' }
    ] } };
    if (name === 'discountNodes') return { discountNodes: { nodes: [...state.discounts.values()].map((d) => ({ id: d.id })) } };
    if (name === 'nodes') return { nodes: vars.ids.map((id) => {
      const d = state.discounts.get(id);
      if (!d) return null;
      return { id, automaticDiscount: {
        title: d.title, status: d.status,
        context: { markets: { nodes: d.markets.map((m) => ({ id: m })) } },
        customerBuys: { items: { productVariants: { nodes: d.buys.map((v) => ({ id: v })) }, collections: { nodes: d.collections.map((c) => ({ id: c })) } } },
        customerGets: { value: { effect: { percentage: d.percent } }, items: { productVariants: { nodes: d.variants.map((v) => ({ id: v })) } } }
      } };
    }) };
    if (name === 'discountAutomaticBxgyCreate') {
      assert.deepEqual(vars.d.tags, [TAG]);
      assert.ok(!('remove' in vars.d.context.markets) && !('productVariantsToRemove' in vars.d.customerGets.items.products) &&
        !('productVariantsToRemove' in vars.d.customerBuys.items.products), 'no remove lists on creation');
      const d = { id: 'gid://shopify/DiscountAutomaticNode/' + state.next++, status: 'ACTIVE', variants: [], buys: [] };
      apply(d, vars.d);
      state.discounts.set(d.id, d);
      return { [name]: { automaticDiscountNode: { id: d.id }, userErrors: [] } };
    }
    if (name === 'discountAutomaticBxgyUpdate') { apply(state.discounts.get(vars.id), vars.d); return { [name]: { userErrors: [] } }; }
    if (name === 'discountAutomaticActivate') { state.discounts.get(vars.id).status = 'ACTIVE'; return { [name]: { userErrors: [] } }; }
    if (name === 'discountAutomaticDeactivate') { state.discounts.get(vars.id).status = 'EXPIRED'; return { [name]: { userErrors: [] } }; }
    if (name === 'discountAutomaticDelete') { state.discounts.delete(vars.id); return { [name]: { userErrors: [] } }; }
    throw new Error('unexpected ' + name);
  }
  return { query, calls, state };
}

test('on: any two hardcovers meet in one discount; softcovers and pair markets stay out', async () => {
  const shop = fakeShop({ hardcovers: 116 });
  const result = await syncHardcoverOffer({ query: shop.query });
  assert.equal(result.hardcovers, 115, 'a book in no collection is left out');
  assert.equal(result.discounts, 3, 'groups A+A, A+B, B+B');
  const made = [...shop.state.discounts.values()];
  assert.deepEqual(made.map((d) => [d.buys.length, d.variants.length]), [[58, 58], [58, 57], [57, 57]]);
  assert.equal(new Set(made.map((d) => d.title)).size, 3);
  assert.equal(made[0].title, 'One more story to treasure: 2nd hardcover 15% off');
  assert.ok(made.every((d) => d.percent === 0.15 && d.markets.join() === 'm-us'));
  const all = made.flatMap((d) => d.buys.concat(d.variants));
  assert.ok(all.every((v) => Number(v.split('/').pop()) % 2 === 0), 'hardcovers only on both sides');
  assert.ok(!all.includes(variant(2)));
  const first = (v) => made.some((d) => d.buys.includes(v));
  assert.ok(all.every(first));

  const again = await syncHardcoverOffer({ query: shop.query });
  assert.deepEqual(again.done, [], 'nothing to write when it already matches');
});

test('a new book is added, a switched-off offer is deactivated, and switched back on', async () => {
  const shop = fakeShop({ hardcovers: 101 });
  await syncHardcoverOffer({ query: shop.query });
  const grown = fakeShop({ hardcovers: 102, discounts: [...shop.state.discounts.values()] });
  const result = await syncHardcoverOffer({ query: grown.query });
  assert.deepEqual(result.done.map((d) => d.action), ['updated', 'created', 'created'], '101 hardcovers need two groups');
  assert.equal(new Set([...grown.state.discounts.values()].flatMap((d) => d.variants)).size, 101);

  const off = fakeShop({ on: false, discounts: [...grown.state.discounts.values()] });
  const stopped = await syncHardcoverOffer({ query: off.query });
  assert.deepEqual(stopped.done.map((d) => d.action), ['deactivated', 'deactivated', 'deactivated']);
  assert.ok(!off.calls.includes('products'), 'off reads no products');

  const back = fakeShop({ hardcovers: 102, discounts: [...off.state.discounts.values()] });
  const started = await syncHardcoverOffer({ query: back.query });
  assert.deepEqual(started.done.map((d) => d.action), ['activated', 'activated', 'activated']);
});

test('fewer groups delete the spare discount; a Shopify refusal throws', async () => {
  const shop = fakeShop({ hardcovers: 150 });
  await syncHardcoverOffer({ query: shop.query });
  const fewer = fakeShop({ hardcovers: 60, discounts: [...shop.state.discounts.values()] });
  const result = await syncHardcoverOffer({ query: fewer.query });
  assert.deepEqual(result.done.map((d) => d.action), ['updated', 'deleted', 'deleted']);

  const failing = fakeShop();
  const query = async (q, v) => (/BxgyCreate/.test(q) ? { discountAutomaticBxgyCreate: { userErrors: [{ message: 'limit is 100' }] } } : failing.query(q, v));
  await assert.rejects(syncHardcoverOffer({ query }), /limit is 100/);
});

test('a discount whose buy side is any book is replaced', async () => {
  const old = { id: 'gid://shopify/DiscountAutomaticNode/1', title: 'old', status: 'ACTIVE', percent: 0.15, markets: ['m-us'], collections: ['c1'], buys: [], variants: [variant(4)] };
  const shop = fakeShop({ hardcovers: 3, discounts: [old] });
  const result = await syncHardcoverOffer({ query: shop.query });
  assert.deepEqual(result.done.map((d) => d.action), ['deleted', 'created']);
  const [made] = [...shop.state.discounts.values()];
  assert.deepEqual(made.buys, made.variants);
  assert.deepEqual(made.collections, []);
});

test('a run already going is not started twice', async () => {
  const kv = new Map([['kbf:hardcover-offer:lock', 1]]);
  const redis = { async set(k, v, o = {}) { if (o.nx && kv.has(k)) return null; kv.set(k, v); return 'OK'; }, async get(k) { return kv.get(k) || null; }, async del(k) { kv.delete(k); } };
  assert.deepEqual(await syncHardcoverOffer({ query: fakeShop().query, redis }), { skipped: 'running' });
  assert.ok(kv.has('kbf:hardcover-offer:lock'), 'the other run keeps its lock');
});

test('a call during a run makes that run go once more, then the lock is freed', async () => {
  const kv = new Map();
  const redis = {
    async set(k, v, o = {}) { if (o.nx && kv.has(k)) return null; kv.set(k, v); return 'OK'; },
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async del(k) { return kv.delete(k) ? 1 : 0; }
  };
  const shop = fakeShop({ on: false });
  let reads = 0;
  let inner = null;
  const query = async (q, v) => {
    if (/query OfferSettings/.test(q) && ++reads === 1) inner = await syncHardcoverOffer({ query, redis });
    return shop.query(q, v);
  };
  await syncHardcoverOffer({ query, redis });
  assert.deepEqual(inner, { skipped: 'running' });
  assert.equal(reads, 2, 'ran once more for the call it missed');
  assert.equal(kv.size, 0, 'lock and mark cleared');
});

test('the sync link page says what the discounts are', async () => {
  const { summary } = await import('../lib/cron/hardcover-offer.js');
  assert.match(summary({ on: true, percent: 15, hardcovers: 114, discounts: 2 }), /15% off a 2nd hardcover, 114 hardcovers in 2 discounts/);
  assert.match(summary({ on: false }), /off in the published theme/);
  assert.match(summary({ skipped: 'running' }), /running/);
});
