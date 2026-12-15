import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { parseVisitorId, visitorId } from '../lib/visitor-id.js';
import { Step, lastStep, logGenerationStep, logStep, readTimeline } from '../lib/visitor-log.js';
import { COMMAND, clarityUrl, isAdmin, respond, validInteraction } from '../lib/btk-bot.js';

const run = async (data, deps, extra = {}) => (await respond({ type: 2, data, ...extra }, deps)).data;

process.env.CRON_SECRET = 'test-secret';

// Enough of Upstash for lib/visitor-log.js.
function fakeRedis() {
  const strings = new Map();
  const lists = new Map();
  const hashes = new Map();
  const sets = new Map();
  const ops = {
    set(k, v) { strings.set(k, v); return 'OK'; },
    get(k) { return strings.has(k) ? strings.get(k) : null; },
    lpush(k, v) { const l = lists.get(k) || []; l.unshift(v); lists.set(k, l); return l.length; },
    ltrim(k, start, stop) { lists.set(k, (lists.get(k) || []).slice(start, stop + 1)); return 'OK'; },
    lrange(k, start, stop) { return (lists.get(k) || []).slice(start, stop + 1); },
    expire() { return 1; },
    hset(k, o) { hashes.set(k, { ...(hashes.get(k) || {}), ...o }); return 1; },
    hsetnx(k, f, v) { const h = hashes.get(k) || {}; if (f in h) return 0; h[f] = v; hashes.set(k, h); return 1; },
    hgetall(k) { return hashes.get(k) || null; },
    hget(k, f) { const h = hashes.get(k); return h && f in h ? h[f] : null; },
    sadd(k, v) { const set = sets.get(k) || new Set(); set.add(v); sets.set(k, set); return 1; },
    smembers(k) { return [...(sets.get(k) || [])]; },
    mget(...ks) { return ks.map((k) => (strings.has(k) ? strings.get(k) : null)); },
    del(...ks) { ks.forEach((k) => strings.delete(k)); return ks.length; }
  };
  return {
    ...ops,
    pipeline() {
      const steps = [];
      const p = new Proxy({}, {
        get: (t, name) => (name === 'exec' ? async () => steps.map((s) => s()) : (...args) => { steps.push(() => ops[name](...args)); return p; })
      });
      return p;
    }
  };
}

const visitor = { id: '', ip: '203.0.113.9', country: 'US', region: 'NC', city: 'Mint Hill', timezone: 'America/New_York', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)' };

test('the Visitor ID is stable for a Shopify id and differs per visitor', () => {
  const a = visitorId({ key: '2bd80319-59e3-49b8-bf4d-1455476a5264', ip: '1.1.1.1' });
  assert.match(a, /^V-[0-9a-f]{8}$/);
  assert.equal(visitorId({ key: '2bd80319-59e3-49b8-bf4d-1455476a5264', ip: '2.2.2.2' }), a);
  assert.notEqual(visitorId({ key: 'aaaaaaaa-59e3-49b8-bf4d-1455476a5264' }), a);
});

test('without a Shopify id, the IP and user agent of the day stand in', () => {
  const day = new Date('2026-11-18T10:00:00Z');
  const same = visitorId({ ip: '1.1.1.1', userAgent: 'x' }, day);
  assert.equal(visitorId({ ip: '1.1.1.1', userAgent: 'x' }, new Date('2026-11-18T23:00:00Z')), same);
  assert.notEqual(visitorId({ ip: '1.1.1.1', userAgent: 'x' }, new Date('2026-11-19T01:00:00Z')), same);
  assert.equal(visitorId({ ip: 'unknown' }), '');
  assert.equal(visitorId({ key: 'bad id with spaces', ip: '' }), '');
});

test('a typed Visitor ID is read in any case and with backticks', () => {
  assert.equal(parseVisitorId(' `v-3F9A2C1D` '), 'V-3f9a2c1d');
  assert.equal(parseVisitorId('V-3f9a2c1'), '');
  assert.equal(parseVisitorId('X-3f9a2c1d'), '');
});

test('interactions are accepted only with Discord\'s signature', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
  const raw = Buffer.from('{"type":1}');
  const ts = '1795012414';
  const sig = sign(null, Buffer.concat([Buffer.from(ts), raw]), privateKey).toString('hex');
  assert.equal(validInteraction(raw, sig, ts, hex), true);
  assert.equal(validInteraction(Buffer.from('{"type":2}'), sig, ts, hex), false);
  assert.equal(validInteraction(raw, sig, '1795012415', hex), false);
  assert.equal(validInteraction(raw, 'zz', ts, hex), false);
  assert.equal(validInteraction(raw, sig, ts, ''), false);
});

test('/btk lists customer with its id parameter', () => {
  const sub = COMMAND.options.find((o) => o.name === 'customer');
  assert.equal(COMMAND.name, 'btk');
  assert.equal(sub.type, 1);
  assert.deepEqual(sub.options.map((o) => [o.name, o.required]), [['id', true]]);
});

test('/btk customer shows a visitor\'s timeline, found by Visitor ID or generation', async () => {
  const redis = fakeRedis();
  const v = { ...visitor, id: visitorId({ key: '2bd80319-59e3-49b8-bf4d-1455476a5264' }) };
  await logStep(redis, v, { kind: Step.page, text: '/' });
  await logStep(redis, v, { kind: Step.preview, text: 'christmas-star-rescue', generation: 'gen-123' });
  await logGenerationStep(redis, 'gen-123', { kind: Step.cover, text: 'Christmas Star Rescue', url: 'https://cdn.example/c.jpg' });
  await logStep(redis, v, { kind: Step.cart, text: 'Christmas Star Rescue · Hardcover' });

  const timeline = await readTimeline(redis, v.id);
  assert.deepEqual(timeline.steps.map((s) => s.kind), ['cart', 'cover', 'preview', 'page']);
  assert.equal((await lastStep(redis, v.id, Step.cover)).url, 'https://cdn.example/c.jpg');

  const data = (value) => ({ name: 'btk', options: [{ type: 1, name: 'customer', options: [{ name: 'id', value }] }] });
  const byId = await run(data(v.id.toLowerCase()), { redis, giftedPreviews: async () => 0 });
  const embed = byId.embeds[0];
  assert.equal(embed.title, '👤 Visitor ' + v.id);
  const lines = embed.description.split('\n');
  assert.match(lines[0], /📄 Page: \//);
  assert.match(lines[2], /🖼️ Cover ready: Christmas Star Rescue \[cover\]\(https:\/\/cdn\.example\/c\.jpg\)/);
  assert.match(lines[3], /🛒 Added to cart/);
  assert.ok(embed.fields.some((f) => f.name === 'Totals' && f.value === '1 pages · 1 covers · 1 carts · 0 orders'));
  assert.ok(embed.fields.some((f) => f.name === 'Where' && f.value.includes(v.id)));

  const byGen = await run(data('gen-123'), { redis, giftedPreviews: async () => 0 });
  assert.equal(byGen.embeds[0].title, '👤 Visitor ' + v.id);
  assert.ok(byGen.embeds[0].fields.some((f) => f.name === 'Found from' && f.value.includes('gen-123')));

  const unknown = await run(data('nope'), { redis });
  assert.match(unknown.content, /No visitor found/);
  assert.match((await run({ name: 'btk', options: [{ name: 'other' }] }, { redis })).content, /Unknown command/);
});

test('a visitor without an id is never logged', async () => {
  const redis = fakeRedis();
  await logStep(redis, { ...visitor, id: '' }, { kind: Step.page, text: '/' });
  assert.equal(await readTimeline(redis, 'V-00000000'), null);
});

test('a request\'s visitor carries the ID from the body\'s Shopify id, shown under the place', async () => {
  const { visitorOf, place } = await import('../lib/discord.js');
  const headers = { 'x-forwarded-for': '203.0.113.9', 'x-vercel-ip-country': 'US', 'user-agent': 'UA' };
  const shopifyId = '2bd80319-59e3-49b8-bf4d-1455476a5264';
  const fromJson = visitorOf({ headers, body: { visitor: shopifyId } });
  const fromText = visitorOf({ headers, body: JSON.stringify({ visitor: shopifyId }) });
  assert.equal(fromJson.id, visitorId({ key: shopifyId }));
  assert.equal(fromText.id, fromJson.id);
  assert.equal(visitorOf({ headers }).id, visitorId({ ip: '203.0.113.9', userAgent: 'UA' }));
  assert.ok(place(fromJson).endsWith('\n`' + fromJson.id + '`'));
});

test('a /btk command is answered in the response itself, not by a later edit', async () => {
  const { PassThrough } = await import('node:stream');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  process.env.DISCORD_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
  process.env.DISCORD_GUILD_ID = '42';
  const { default: handler } = await import('../api/discord.js');
  const body = JSON.stringify({ type: 2, guild_id: '42', application_id: '1', token: 't', data: { name: 'btk', options: [{ type: 1, name: 'customer', options: [{ name: 'id', value: 'V-3f9a2c1d' }] }] } });
  const ts = '1795012414';
  const req = new PassThrough();
  req.method = 'POST';
  req.headers = { 'x-signature-ed25519': sign(null, Buffer.from(ts + body), privateKey).toString('hex'), 'x-signature-timestamp': ts };
  req.end(body);
  const sent = {};
  const res = { status(code) { sent.status = code; return this; }, json(payload) { sent.body = payload; return this; } };
  await handler(req, res);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.type, 4);
  assert.match(sent.body.data.content, /Redis is not configured/);
  assert.deepEqual(sent.body.data.allowed_mentions, { parse: [] });
});

const ADMIN = { member: { permissions: String(1 << 3), user: { username: 'shark' } } };
const MEMBER = { member: { permissions: '0', user: { username: 'guest' } } };

async function seeded(steps = 3) {
  const redis = fakeRedis();
  const v = { ...visitor, id: visitorId({ key: '2bd80319-59e3-49b8-bf4d-1455476a5264' }), key: '2bd80319-59e3-49b8-bf4d-1455476a5264' };
  for (let i = 0; i < steps; i++) await logStep(redis, v, { kind: Step.page, text: '/p' + i });
  return { redis, v };
}

test('only Administrator or Manage Server counts as admin', () => {
  assert.equal(isAdmin(ADMIN), true);
  assert.equal(isAdmin({ member: { permissions: String(1 << 5) } }), true);
  assert.equal(isAdmin(MEMBER), false);
  assert.equal(isAdmin({}), false);
});

test('a long timeline pages with Older and Newer buttons, and links Clarity', async () => {
  const { redis, v } = await seeded(30);
  const deps = { redis, giftedPreviews: async () => 0 };
  const first = await run({ name: 'btk', options: [{ name: 'customer', options: [{ name: 'id', value: v.id }] }] }, deps);
  const labels = first.components.map((row) => row.components.map((b) => b.label));
  assert.deepEqual(labels, [['Older steps', 'Clarity recordings'], ['Gift previews', 'Reset uploads', 'Upload link', 'Block']]);
  assert.match(first.embeds[0].footer.text, /Steps 1–25 of 30/);
  assert.equal(first.components[0].components[1].url, clarityUrl(v.key));
  assert.match(clarityUrl(v.key), /CustomUserId=is%3B2bd80319-59e3-49b8-bf4d-1455476a5264$/);

  const older = await respond({ type: 3, data: { custom_id: 'btk:page:' + v.id + ':25' }, ...MEMBER }, deps);
  assert.equal(older.type, 7);
  assert.match(older.data.embeds[0].footer.text, /Steps 26–30 of 30/);
  assert.deepEqual(older.data.components[0].components.map((b) => b.label).slice(0, 1), ['Newer steps']);
  assert.match(older.data.embeds[0].description.split('\n').pop(), /\/p4$/);
});

test('gifts need an admin, go to the visitor\'s last IP and join their timeline', async () => {
  const { redis, v } = await seeded();
  const given = [];
  const reset = [];
  const deps = { redis, giftPreviews: async (ip, n) => { given.push([ip, n]); return n; }, giftedPreviews: async () => 0, resetUploads: async (ip, customer) => { reset.push([ip, customer]); } };
  const gift = (extra, count = 3) => run({ name: 'btk', options: [{ name: 'gift', options: [{ name: 'id', value: v.id }, { name: 'count', value: count }] }] }, deps, extra);

  assert.match((await gift(MEMBER)).content, /Only server admins/);
  assert.match((await gift(ADMIN, 50)).content, /from 1 to 20/);
  assert.match((await gift(ADMIN)).content, /Gifted 3 previews/);
  assert.deepEqual(given, [['203.0.113.9', 3]]);
  assert.deepEqual(reset, [['203.0.113.9', '']]);
  const timeline = await readTimeline(redis, v.id);
  assert.equal(timeline.steps[0].kind, Step.gift);
  assert.match(timeline.steps[0].text, /3 previews by shark/);
});

test('the gift button opens a form, and its answer gifts that many', async () => {
  const { redis, v } = await seeded();
  const given = [];
  const deps = { redis, giftPreviews: async (ip, n) => { given.push(n); return n; }, resetUploads: async () => {} };
  assert.match((await respond({ type: 3, data: { custom_id: 'btk:gift:' + v.id }, ...MEMBER }, deps)).data.content, /Only server admins/);
  const modal = await respond({ type: 3, data: { custom_id: 'btk:gift:' + v.id }, ...ADMIN }, deps);
  assert.equal(modal.type, 9);
  assert.equal(modal.data.custom_id, 'btk:giftform:' + v.id);
  const submitted = await respond({ type: 5, data: { custom_id: 'btk:giftform:' + v.id, components: [{ type: 1, components: [{ custom_id: 'count', value: '4' }] }] }, ...ADMIN }, deps);
  assert.equal(submitted.data.flags, 64);
  assert.match(submitted.data.content, /Gifted 4 previews/);
  assert.deepEqual(given, [4]);
});

test('upload reset works from the command and the button, for admins only', async () => {
  const { redis, v } = await seeded();
  const reset = [];
  const deps = { redis, resetUploads: async (ip, customer) => { reset.push([ip, customer]); } };
  const cmd = await run({ name: 'btk', options: [{ name: 'upload-reset', options: [{ name: 'id', value: v.id }] }] }, deps, ADMIN);
  assert.match(cmd.content, /can upload photos again/);
  const denied = await respond({ type: 3, data: { custom_id: 'btk:reset:' + v.id }, ...MEMBER }, deps);
  assert.match(denied.data.content, /Only server admins/);
  const { linkCustomer } = await import('../lib/visitor-log.js');
  await linkCustomer(redis, v.id, '9876543210', 'signed in');
  await run({ name: 'btk', options: [{ name: 'upload-reset', options: [{ name: 'id', value: v.id }] }] }, deps, ADMIN);
  assert.deepEqual(reset, [['203.0.113.9', ''], ['203.0.113.9', '9876543210']]);
});

test('a block covers the visitor, their IP and customer, shows on the card and lifts', async () => {
  const { isBlocked } = await import('../lib/blocklist.js');
  const { linkCustomer } = await import('../lib/visitor-log.js');
  const { redis, v } = await seeded();
  await linkCustomer(redis, v.id, '9876543210', 'signed in');
  const rows = [];
  const deps = { redis, giftedPreviews: async () => 0, later: () => {}, appendRows: async (tab, r) => { rows.push([tab, ...r]); return true; } };
  const cmd = (name, extra, more = []) => run({ name: 'btk', options: [{ name, options: [{ name: 'id', value: v.id }, ...more] }] }, deps, extra);

  assert.match((await cmd('block', MEMBER)).content, /Only server admins/);
  assert.equal(await isBlocked(redis, { id: v.id }), false);
  assert.match((await cmd('block', ADMIN, [{ name: 'days', value: 7 }])).content, /Blocked .*203\.0\.113\.9.*customer 9876543210 for 7 days/);
  assert.equal(await isBlocked(redis, { id: 'V-00000000', ip: '203.0.113.9' }), true);
  assert.equal(await isBlocked(redis, { id: 'V-00000000', customer: '9876543210' }), true);
  assert.equal(await isBlocked(redis, { id: 'V-00000000', ip: '198.51.100.1' }), false);

  const card = await cmd('customer', MEMBER);
  assert.ok(card.embeds[0].fields.some((f) => /Blocked/.test(f.name) && /by shark/.test(f.value)));
  assert.equal(card.components[1].components[3].custom_id, 'btk:unblock:' + v.id);

  const lifted = await respond({ type: 3, data: { custom_id: 'btk:unblock:' + v.id }, ...ADMIN }, deps);
  assert.match(lifted.data.content, /can make covers again/);
  assert.equal(await isBlocked(redis, { id: v.id, ip: '203.0.113.9', customer: '9876543210' }), false);
  assert.match((await cmd('unblock', ADMIN)).content, /is not blocked/);
  const timeline = await readTimeline(redis, v.id);
  assert.deepEqual(timeline.steps.slice(0, 2).map((s) => s.kind), [Step.unblock, Step.block]);

  assert.deepEqual(rows.map(([tab, r]) => [tab, r.Action, r['Visitor ID'], r.IP, r.Customer, r.By]), [
    ['Blocked', 'Blocked', v.id, '203.0.113.9', '9876543210', 'shark'],
    ['Blocked', 'Unblocked', v.id, '203.0.113.9', '9876543210', 'shark']
  ]);
  assert.equal(rows[0][1].Days, 7);
  assert.match(rows[0][1].Until, /^\d{4}-\d\d-\d\dT/);

  const viaButton = await respond({ type: 3, data: { custom_id: 'btk:block:' + v.id }, ...ADMIN }, deps);
  assert.match(viaButton.data.content, /for 30 days/);
});

test('the block check fails open', async () => {
  const { isBlocked } = await import('../lib/blocklist.js');
  assert.equal(await isBlocked({ mget: async () => { throw new Error('down'); } }, { id: 'V-12345678' }), false);
  assert.equal(await isBlocked(null, { id: 'V-12345678' }), false);
});

test('an order number finds its buyer', async () => {
  const { linkOrder } = await import('../lib/visitor-log.js');
  const { redis, v } = await seeded();
  await linkOrder(redis, v.id, ['#btk-1234', '6512345678']);
  const deps = { redis, giftedPreviews: async () => 0 };
  const order = (number) => run({ name: 'btk', options: [{ name: 'order', options: [{ name: 'number', value: number }] }] }, deps);
  for (const number of ['#btk-1234', 'BTK-1234', '6512345678']) assert.equal((await order(number)).embeds[0].title, '👤 Visitor ' + v.id);
  assert.match((await order('#btk-9')).content, /No buyer found/);
});

test('today and balance answer with their cards', async () => {
  const redis = fakeRedis();
  redis.pfcount = () => 7;
  const day = { day: '2026-11-18', visitors: 7, count: { visits: 9, preview_started: 3, preview_ready: 2, checkout_completed: 1 }, revenue: { USD: 71.99 }, sources: { Google: 5, Instagram: 2 }, countries: { US: 4 } };
  const { todayEmbed, balanceEmbed } = await import('../lib/btk-bot.js');
  const today = todayEmbed(day);
  assert.ok(today.fields.some((f) => f.name === 'Previews' && f.value === '3 started · 2 ready · 0 failed'));
  assert.ok(today.fields.some((f) => f.name === 'Revenue' && f.value === '71.99 USD'));

  const deps = { redis, falBalance: async () => 12.5 };
  const card = (await run({ name: 'btk', options: [{ name: 'balance' }] }, deps)).embeds[0];
  assert.match(card.fields[0].value, /\$12\.50/);
  assert.match(card.fields[1].value, /No balance API/);
  assert.match(card.fields[2].value, /No balance API/);
  assert.match(balanceEmbed({ fal: null }).fields[0].value, /Could not read it/);
});

test('a verified customer joins the timeline once and finds the visitor by admin link', async () => {
  process.env.SHOPIFY_SHOP = 'eytisc-0a.myshopify.com';
  const { linkCustomer } = await import('../lib/visitor-log.js');
  const { redis, v } = await seeded();
  const phone = { ...visitor, id: visitorId({ key: 'aaaaaaaa-59e3-49b8-bf4d-1455476a5264' }), userAgent: 'Android' };
  await logStep(redis, phone, { kind: Step.page, text: '/' });
  await linkCustomer(redis, v.id, '31427367502074', 'signed in');
  await linkCustomer(redis, v.id, '31427367502074', 'signed in');
  await linkCustomer(redis, phone.id, '31427367502074', 'ordered');
  await linkCustomer(redis, v.id, 'not-a-number', 'signed in');

  const steps = (await readTimeline(redis, v.id)).steps.filter((st) => st.kind === Step.account);
  assert.deepEqual(steps.map((st) => st.text), ['signed in · customer 31427367502074']);

  // The phone was seen last, so the admin link opens its timeline, naming the other device.
  await redis.hset('kbf:who:' + phone.id + ':info', { last: Date.now() + 1000 });
  const deps = { redis, giftedPreviews: async () => 0 };
  const find = (value) => run({ name: 'btk', options: [{ name: 'customer', options: [{ name: 'id', value }] }] }, deps);
  const byLink = (await find('https://admin.shopify.com/store/eytisc-0a/customers/31427367502074')).embeds[0];
  assert.equal(byLink.title, '👤 Visitor ' + phone.id);
  const field = (name) => (byLink.fields.find((f) => f.name === name) || {}).value;
  assert.equal(field('Shopify customer'), '[31427367502074](https://admin.shopify.com/store/eytisc-0a/customers/31427367502074)');
  assert.equal(field('Same customer'), '`' + v.id + '`');
  assert.match(field('Found from'), /customer 31427367502074/);
  assert.equal((await find('customer 31427367502074')).embeds[0].title, '👤 Visitor ' + phone.id);
  assert.equal((await find('31427367502074')).embeds[0].title, '👤 Visitor ' + phone.id);
  assert.match((await find('https://admin.shopify.com/store/eytisc-0a/customers/999')).content, /No visitor found/);

  const asked = [];
  deps.customerOfEmail = async (email) => (asked.push(email), email === 'parent@example.com' ? '31427367502074' : '');
  const byEmail = (await find(' Parent@Example.com ')).embeds[0];
  assert.equal(byEmail.title, '👤 Visitor ' + phone.id);
  assert.match(byEmail.fields.find((f) => f.name === 'Found from').value, /customer 31427367502074/);
  assert.match((await find('nobody@example.com')).content, /No visitor found/);
  assert.deepEqual(asked, ['parent@example.com', 'nobody@example.com']);
  deps.customerOfEmail = async () => { throw new Error('shopify-graphql-error'); };
  assert.match((await find('parent@example.com')).content, /read_customers/);
});

test('a customer id on a card links to its Shopify admin page', async () => {
  const { customerLink } = await import('../lib/discord.js');
  const before = process.env.SHOPIFY_SHOP;
  process.env.SHOPIFY_SHOP = 'eytisc-0a.myshopify.com';
  assert.equal(customerLink('31427367502074'), '[31427367502074](https://admin.shopify.com/store/eytisc-0a/customers/31427367502074)');
  assert.equal(customerLink('abc'), 'abc');
  process.env.SHOPIFY_SHOP = '';
  assert.equal(customerLink('31427367502074'), '31427367502074');
  process.env.SHOPIFY_SHOP = before || '';
});

test('/btk share stores the cover and answers with its link, for admins only', async () => {
  const redis = fakeRedis();
  const titles = new Map([['the-balance-of-bravery', 'The Balance of Bravery'], ['christmas-star-rescue', 'Christmas Star Rescue']]);
  const made = [];
  const deps = {
    redis,
    r2Configured: () => true,
    bookTitles: async () => titles,
    shareCover: async (r, cover) => { made.push(cover); return { coverUrl: 'https://cdn.example/previews/yara.jpg', shareUrl: 'https://s.booktokids.com/yara-abc234', teamUrl: 'https://s.booktokids.com/yara-abc234?team=1' }; }
  };
  const image = { url: 'https://cdn.discordapp.com/attachments/1/2/cover.png', content_type: 'image/png', size: 900000 };
  const photo = { url: 'https://cdn.discordapp.com/attachments/1/3/yara.jpg', content_type: 'image/jpeg', size: 700000 };
  const share = (extra, opts = {}) => respond({
    type: 2,
    data: {
      name: 'btk',
      options: [{ type: 1, name: 'share', options: [
        { name: 'image', value: 'a1' }, { name: 'photo', value: 'a2' }, { name: 'name', value: '  Yara  Rita ' }, { name: 'book', value: opts.book || 'the-balance-of-bravery' }, { name: 'age', value: 9 }
      ] }],
      resolved: { attachments: { a1: opts.image || image, ...(opts.photo === null ? {} : { a2: opts.photo || photo }) } }
    },
    ...extra
  }, deps);

  assert.match((await share(MEMBER)).data.content, /Only server admins/);
  assert.match((await share(ADMIN, { book: 'nope' })).data.content, /Pick the book/);
  assert.match((await share(ADMIN, { image: { ...image, content_type: 'application/pdf' } })).data.content, /JPEG, PNG or WebP/);
  assert.match((await share(ADMIN, { image: { ...image, url: 'https://evil.example/x.png' } })).data.content, /Attach the cover/);
  assert.match((await share(ADMIN, { photo: null })).data.content, /Attach the child's photo/);
  assert.match((await share(ADMIN, { photo: { ...photo, content_type: 'image/heic' } })).data.content, /child's photo must be a JPEG, PNG or WebP/);
  assert.equal(made.length, 0, 'no link without a usable photo');

  const ok = (await share(ADMIN)).data.embeds[0];
  assert.equal(ok.title, '🔗 Share link for Yara Rita');
  assert.match(ok.description, /https:\/\/s\.booktokids\.com\/yara-abc234\n/);
  assert.equal(ok.image.url, 'https://cdn.example/previews/yara.jpg');
  assert.equal(made.length, 1);
  assert.deepEqual({ ...made[0], language: made[0].language.code }, {
    attachment: image, photo, childName: 'Yara Rita', handle: 'the-balance-of-bravery', bookTitle: 'The Balance of Bravery', age: '9', language: 'en'
  });

  const choices = await respond({ type: 4, data: { name: 'btk', options: [{ name: 'share', options: [{ name: 'book', value: 'christ', focused: true }] }] } }, deps);
  assert.equal(choices.type, 8);
  assert.deepEqual(choices.data.choices, [{ name: 'Christmas Star Rescue', value: 'christmas-star-rescue' }]);
});

test('shareCover stores the cover and an upright photo an order can find', async () => {
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
  // A phone photo lying on its side, with the turn only in its EXIF.
  const phone = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#0f0' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const { shareCover } = await import('../lib/btk-share.js');
  const { readPreviewRecord } = await import('../lib/preview-record.js');
  const { previewPhoto } = await import('../lib/order-feed.js');
  const redis = fakeRedis();
  const cover = {
    attachment: { url: 'https://cdn.discordapp.com/a/b/c.png', content_type: 'image/png' },
    photo: { url: 'https://cdn.discordapp.com/a/b/p.jpg', content_type: 'image/jpeg' },
    childName: 'Yara Rita', handle: 'the-balance-of-bravery', bookTitle: 'The Balance of Bravery', age: '9', language: { code: 'en' }
  };
  const stored = [];
  const put = async (key, body, type) => stored.push({ key, body, type });
  const fetchImage = async (url) => (url.endsWith('p.jpg') ? { buf: phone, contentType: 'image/jpeg' } : { buf: png, contentType: 'image/png' });
  const out = await shareCover(redis, cover, { fetchImage, put });

  assert.equal(stored.length, 2);
  const [image, photo] = stored;
  assert.match(image.key, /^previews\/yara-rita_9_en_the-balance-of-bravery_[a-z0-9]+\.jpg$/);
  assert.deepEqual([image.type, image.body[0] === 0xff], ['image/jpeg', true]);
  assert.ok(out.coverUrl.endsWith(image.key));
  const id = /_([a-z0-9]+)\.jpg$/.exec(image.key)[1];
  assert.equal(photo.key, 'photos/yara-rita_9_en_' + id + '.jpg');
  const meta = await sharp(photo.body).metadata();
  assert.deepEqual([meta.width, meta.height], [768, 1024], 'upright, 1024px');

  assert.ok((await previewPhoto(id, (g) => readPreviewRecord(redis, g))).endsWith(photo.key));
  assert.equal((await readPreviewRecord(redis, id)).themeId, undefined, 'no free fix on a hand-made cover');

  // A small PNG photo is kept as it is.
  stored.length = 0;
  await shareCover(redis, cover, { fetchImage: async () => ({ buf: png, contentType: 'image/png' }), put });
  assert.match(stored[1].key, /\.png$/);
  assert.equal(stored[1].type, 'image/png');

  const unreadable = async (url) => (url.endsWith('p.jpg') ? { buf: Buffer.from('nope'), contentType: 'image/jpeg' } : fetchImage(url));
  stored.length = 0;
  await assert.rejects(shareCover(redis, cover, { fetchImage: unreadable, put }));
  assert.equal(stored.length, 0, 'nothing stored without a readable photo');
});

test('/btk book and the Make the book button start an order\'s books for admins only', async () => {
  const redis = fakeRedis();
  const later = [];
  const started = [];
  const payload = { id: 19104799523066, name: '#BTK-1084' };
  const deps = {
    redis,
    later: (p) => later.push(p),
    orderPayload: async (n) => (String(n).replace(/^#?(btk-)?/i, '') === '1084' ? payload : null),
    startOrder: async (_r, p, by) => { started.push([p.name, by]); return ['k1']; }
  };
  const cmd = (number, who = ADMIN) => run({ name: 'btk', options: [{ name: 'book', options: [{ name: 'number', value: number }] }] }, deps, who);
  assert.match((await cmd('1084', MEMBER)).content, /Only server admins/);
  assert.match((await cmd('9999')).content, /No order `9999` in Shopify/);
  assert.equal(started.length, 0);
  const ok = await cmd('#btk-1084');
  assert.match(ok.content, /Starting the books of \*\*#BTK-1084\*\*/);
  assert.equal(ok.flags, 64);
  await Promise.all(later);
  assert.deepEqual(started, [['#BTK-1084', 'shark']]);

  // The button in the order's post: started once, then disabled with who pressed it.
  const message = { content: '📕 Automatic book production is off…', components: [{ type: 1, components: [{ type: 2, style: 1, label: 'Make the book', custom_id: 'btk:bookstart:BTK-1084' }] }] };
  const press = await respond({ type: 3, data: { custom_id: 'btk:bookstart:BTK-1084' }, message, ...ADMIN }, deps);
  assert.equal(press.type, 7);
  assert.match(press.data.content, /Started by shark\./);
  assert.equal(press.data.components[0].components[0].disabled, true);
  await Promise.all(later);
  assert.equal(started.length, 2);
  const guest = await respond({ type: 3, data: { custom_id: 'btk:bookstart:BTK-1084' }, message, ...MEMBER }, deps);
  assert.equal(guest.type, 4);
  assert.match(guest.data.content, /Only server admins/);
  const bad = await respond({ type: 3, data: { custom_id: 'btk:bookstart:a b' }, message, ...ADMIN }, deps);
  assert.match(bad.data.content, /out of date/);
  assert.ok(COMMAND.options.some((o) => o.name === 'book'));
});
