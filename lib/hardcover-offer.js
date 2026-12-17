// The theme's "Second book offer" (theme settings, sb_*) as Shopify automatic
// discounts: buy a hardcover, get a second hardcover 15% off. A softcover
// doesn't count as the first book.
//
// A Buy X get Y discount takes at most 100 picked variants per side, and the
// store has more hardcovers than that, so the hardcovers are split into groups
// and there is one discount per pair of groups (A+A, A+B, B+B), so any two
// hardcovers meet in one of them. None combines with another discount and
// each is used once per order, so an order still gets one 15%. Books in no
// collection (the custom storybook) are left out, as in past offers. Markets named
// "… 2 hardcovers ship free" are left out: those buyers already get free
// shipping on the second hardcover.
//
// syncHardcoverOffer() makes Shopify match the published theme: on → the
// discounts exist, are active and hold every hardcover; off → they are
// deactivated. It runs when Shopify says a product or the theme changed
// (factory app webhooks, lib/webhooks/shopify.js), from the theme settings'
// sync link and once a day as a safety net (lib/cron/hardcover-offer.js), and
// only writes what differs. A request that arrives mid-run is folded into one
// more run after it. The discounts carry the tag below; their ids are also
// kept in Redis, since Shopify's search finds a new discount a little late.

export const TAG = 'kbf-hardcover-offer';
export const MAX_VARIANTS = 100;
const IDS_KEY = 'kbf:hardcover-offer:ids';
const LOCK_KEY = 'kbf:hardcover-offer:lock';
const AGAIN_KEY = 'kbf:hardcover-offer:again';
const PAIR_MARKET = /2 hardcovers ship free/i;
const HARDCOVER = /^hardcover$/i;
const DEFAULTS = { on: false, percent: 15, headline: 'One more story to treasure' };

const SETTINGS = `
  query OfferSettings {
    themes(first: 1, roles: [MAIN]) { nodes { files(filenames: ["config/settings_data.json"]) { nodes {
      body { ... on OnlineStoreThemeFileBodyText { content } }
    } } } }
  }`;

const PRODUCTS = `
  query Hardcovers($after: String) {
    products(first: 100, after: $after, query: "status:active") {
      nodes {
        collections(first: 1) { nodes { id } }
        variants(first: 10) { nodes { id selectedOptions { name value } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

const SCOPE = `
  query OfferScope {
    markets(first: 50) { nodes { id name status } }
  }`;

const FOUND = `
  query OfferDiscounts($query: String!) {
    discountNodes(first: 50, query: $query) { nodes { id } }
  }`;

const READ = `
  query OfferRead($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on DiscountAutomaticNode {
        id
        automaticDiscount {
          ... on DiscountAutomaticBxgy {
            title status
            context { ... on DiscountMarkets { markets(first: 50) { nodes { id } } } }
            customerBuys { items {
              ... on DiscountProducts { productVariants(first: 100) { nodes { id } } }
              ... on DiscountCollections { collections(first: 250) { nodes { id } } }
            } }
            customerGets {
              value { ... on DiscountOnQuantity { effect { ... on DiscountPercentage { percentage } } } }
              items { ... on DiscountProducts { productVariants(first: 100) { nodes { id } } } }
            }
          }
        }
      }
    }
  }`;

const RESULT = 'userErrors { field message }';
const CREATE = `mutation($d: DiscountAutomaticBxgyInput!) { discountAutomaticBxgyCreate(automaticBxgyDiscount: $d) { automaticDiscountNode { id } ${RESULT} } }`;
const UPDATE = `mutation($id: ID!, $d: DiscountAutomaticBxgyInput!) { discountAutomaticBxgyUpdate(id: $id, automaticBxgyDiscount: $d) { automaticDiscountNode { id } ${RESULT} } }`;
const ACTIVATE = `mutation($id: ID!) { discountAutomaticActivate(id: $id) { automaticDiscountNode { id } ${RESULT} } }`;
const DEACTIVATE = `mutation($id: ID!) { discountAutomaticDeactivate(id: $id) { automaticDiscountNode { id } ${RESULT} } }`;
const DELETE = `mutation($id: ID!) { discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId ${RESULT} } }`;

// sb_* from settings_data.json (which opens with a comment block). A setting
// left at its schema default isn't in the file, so the defaults mirror the
// theme's schema; off when the file can't be read.
export function offerFromSettings(content) {
  try {
    const data = JSON.parse(String(content || '').replace(/^\s*\/\*[\s\S]*?\*\/\s*/, ''));
    const current = typeof data.current === 'string' ? (data.presets || {})[data.current] : data.current;
    if (!current) return { ...DEFAULTS };
    const percent = Number(current.sb_percent);
    const headline = String(current.sb_headline || '').trim();
    return {
      on: current.sb_enabled === true,
      percent: percent >= 1 && percent <= 100 ? percent : DEFAULTS.percent,
      headline: headline || DEFAULTS.headline
    };
  } catch (e) {
    return { ...DEFAULTS };
  }
}

// Automatic discounts need unique titles, so each group gets its own wording
// (a buyer only ever sees one).
const TITLES = [
  (h, p) => `${h}: 2nd hardcover ${p}% off`,
  (h, p) => `${h}: ${p}% off the 2nd hardcover`,
  (h, p) => `${h}: ${p}% off your 2nd hardcover`
];
export function offerTitle({ headline, percent }, index = 0) {
  const words = TITLES[index % TITLES.length](headline, percent);
  return index < TITLES.length ? words : `${words} (${Math.floor(index / TITLES.length) + 1})`;
}

// Even groups of at most MAX_VARIANTS, in id order, so a new book moves few variants.
export function variantGroups(ids, max = MAX_VARIANTS) {
  const sorted = [...new Set(ids)].sort((a, b) => numericId(a) - numericId(b));
  const count = Math.max(1, Math.ceil(sorted.length / max));
  const size = Math.ceil(sorted.length / count);
  const groups = [];
  for (let i = 0; i < count; i++) groups.push(sorted.slice(i * size, (i + 1) * size));
  return groups;
}

function numericId(gid) {
  return Number(String(gid).split('/').pop()) || 0;
}

const isHardcover = (variant) => (variant.selectedOptions || []).some((o) => HARDCOVER.test(String(o.value || '').trim()));

async function hardcoverIds(run) {
  const ids = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await run(PRODUCTS, { after });
    const products = data.products;
    for (const product of products.nodes) {
      if (!product.collections.nodes.length) continue;
      for (const variant of product.variants.nodes) if (isHardcover(variant)) ids.push(variant.id);
    }
    if (!products.pageInfo.hasNextPage) break;
    after = products.pageInfo.endCursor;
  }
  return ids;
}

function checked(data, name) {
  const result = data && data[name];
  const errors = (result && result.userErrors) || [];
  if (errors.length) throw new Error(name + ': ' + errors.map((e) => e.message).join('; '));
  return result;
}

// What a managed discount holds now, in the shape of what it should hold.
function current(node) {
  const d = node.automaticDiscount || {};
  const ids = (connection) => ((connection && connection.nodes) || []).map((n) => n.id);
  const gets = d.customerGets || {};
  const buys = (d.customerBuys && d.customerBuys.items) || {};
  return {
    id: node.id,
    title: d.title || '',
    status: d.status || '',
    markets: ids(d.context && d.context.markets),
    buys: ids(buys.productVariants),
    collections: ids(buys.collections),
    variants: ids(gets.items && gets.items.productVariants),
    percent: Math.round(Number(gets.value && gets.value.effect && gets.value.effect.percentage) * 100)
  };
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const minus = (a, b) => a.filter((x) => !b.includes(x));

// Shopify refuses "remove" lists on creation, so they are only sent on updates.
function input(want, have) {
  const change = (add, held, keys) => (have ? { [keys[0]]: add, [keys[1]]: minus(held, add) } : { [keys[0]]: add });
  return {
    title: want.title,
    usesPerOrderLimit: '1',
    combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
    context: { markets: change(want.markets, have && have.markets, ['add', 'remove']) },
    customerBuys: {
      value: { quantity: '1' },
      items: { products: change(want.buys, have && have.buys, ['productVariantsToAdd', 'productVariantsToRemove']) }
    },
    customerGets: {
      value: { discountOnQuantity: { quantity: '1', effect: { percentage: want.percent / 100 } } },
      items: { products: change(want.variants, have && have.variants, ['productVariantsToAdd', 'productVariantsToRemove']) }
    }
  };
}

function differs(want, have) {
  return have.title !== want.title || have.percent !== want.percent ||
    !sameSet(have.markets, want.markets) || !sameSet(have.buys, want.buys) || !sameSet(have.variants, want.variants);
}

async function managedIds(run, redis) {
  const stored = (redis && (await redis.get(IDS_KEY))) || [];
  const found = await run(FOUND, { query: 'tag:' + TAG });
  return [...new Set([].concat(stored, found.discountNodes.nodes.map((n) => n.id)))];
}

async function readManaged(run, ids) {
  if (!ids.length) return [];
  const data = await run(READ, { ids });
  return data.nodes.filter((n) => n && n.automaticDiscount && n.automaticDiscount.title !== undefined).map(current)
    .sort((a, b) => numericId(a.id) - numericId(b.id));
}

// Makes Shopify's discounts match the theme. Returns what it did. One run at a
// time; a call during a run marks it to go once more, so a burst of webhooks
// (a bulk product edit) costs at most two runs.
export async function syncHardcoverOffer({ query, redis, now = new Date() } = {}) {
  const run = query || (await import('./shopify.js')).adminGraphQL;
  if (!redis) return syncOnce(run, null, now);
  if (!(await redis.set(LOCK_KEY, 1, { nx: true, ex: 120 }))) {
    await redis.set(AGAIN_KEY, 1, { ex: 300 });
    return { skipped: 'running' };
  }
  try {
    let result = await syncOnce(run, redis, now);
    for (let i = 0; i < 2 && (await redis.del(AGAIN_KEY)); i++) result = await syncOnce(run, redis, now);
    return result;
  } finally {
    await redis.del(LOCK_KEY);
  }
}

async function syncOnce(run, redis, now) {
  const settings = await run(SETTINGS);
  const file = settings && settings.themes && settings.themes.nodes[0] && settings.themes.nodes[0].files.nodes[0];
  const offer = offerFromSettings(file && file.body && file.body.content);
  const managed = await readManaged(run, await managedIds(run, redis));
  const done = [];

  if (!offer.on) {
    for (const have of managed) {
      if (have.status !== 'ACTIVE' && have.status !== 'SCHEDULED') continue;
      checked(await run(DEACTIVATE, { id: have.id }), 'discountAutomaticDeactivate');
      done.push({ id: have.id, action: 'deactivated' });
    }
    return { on: false, discounts: managed.length, done };
  }

  const [variants, scope] = await Promise.all([hardcoverIds(run), run(SCOPE)]);
  if (!variants.length) throw new Error('no hardcover variants found');
  const markets = scope.markets.nodes.filter((m) => m.status === 'ACTIVE' && !PAIR_MARKET.test(m.name)).map((m) => m.id);
  const groups = variantGroups(variants);
  const pairs = [];
  for (let a = 0; a < groups.length; a++) for (let b = a; b < groups.length; b++) pairs.push([groups[a], groups[b]]);
  const kept = [];

  for (let i = 0; i < pairs.length; i++) {
    const want = { percent: offer.percent, markets, title: offerTitle(offer, i), buys: pairs[i][0], variants: pairs[i][1] };
    let have = managed[i];
    // A buy side of collections (any book) can't be switched to variants in place.
    if (have && have.collections.length) {
      checked(await run(DELETE, { id: have.id }), 'discountAutomaticDelete');
      done.push({ id: have.id, action: 'deleted' });
      have = null;
    }
    if (!have) {
      const d = { ...input(want), startsAt: now.toISOString(), tags: [TAG] };
      const made = checked(await run(CREATE, { d }), 'discountAutomaticBxgyCreate');
      kept.push(made.automaticDiscountNode.id);
      done.push({ id: made.automaticDiscountNode.id, action: 'created', variants: want.variants.length });
      continue;
    }
    kept.push(have.id);
    if (differs(want, have)) {
      checked(await run(UPDATE, { id: have.id, d: input(want, have) }), 'discountAutomaticBxgyUpdate');
      done.push({ id: have.id, action: 'updated', variants: want.variants.length });
    }
    if (have.status !== 'ACTIVE') {
      checked(await run(ACTIVATE, { id: have.id }), 'discountAutomaticActivate');
      done.push({ id: have.id, action: 'activated' });
    }
  }
  // Fewer groups than before: the spare discounts go.
  for (const have of managed.slice(pairs.length)) {
    checked(await run(DELETE, { id: have.id }), 'discountAutomaticDelete');
    done.push({ id: have.id, action: 'deleted' });
  }
  if (redis) await redis.set(IDS_KEY, kept);
  return { on: true, percent: offer.percent, hardcovers: variants.length, discounts: kept.length, done };
}
