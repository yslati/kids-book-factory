import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LINK_SECONDS, MAX_FILE_BYTES, MAX_LINK_BYTES, MAX_LINK_FILES,
  MAX_AHEAD_SECONDS, claimPending, expireLink, extendLink, folderOf, folderPhotos, isActive, isUploadCode, linkUsage, newUploadCode, openLink, readLink,
  reserveUpload, sniffImage, timeLeft, unusedExpired
} from '../lib/customer-upload.js';
import { handleCustomerUpload } from '../lib/customer-upload-handler.js';
import { customerMessage, respond } from '../lib/btk-bot.js';
import { reminderMessage } from '../lib/cron/upload-reminders.js';

const MB = 1024 * 1024;

// Enough of Upstash for lib/customer-upload.js.
function fakeRedis() {
  const strings = new Map();
  const hashes = new Map();
  const zsets = new Map();
  const zset = (k) => zsets.get(k) || zsets.set(k, new Map()).get(k);
  const hash = (k) => hashes.get(k) || hashes.set(k, {}).get(k);
  return {
    strings,
    set(k, v, opts = {}) { if (opts.nx && strings.has(k)) return null; strings.set(k, v); return 'OK'; },
    get(k) { return strings.has(k) ? strings.get(k) : null; },
    expire() { return 1; },
    hincrby(k, f, n) { const h = hash(k); h[f] = (Number(h[f]) || 0) + n; return h[f]; },
    hset(k, o) { Object.assign(hash(k), o); return 1; },
    hget(k, f) { const h = hashes.get(k); return h && f in h ? h[f] : null; },
    hdel(k, f) { const h = hashes.get(k); if (!h || !(f in h)) return 0; delete h[f]; return 1; },
    hgetall(k) { return hashes.get(k) || null; },
    smembers() { return []; },
    zadd(k, { score, member }) { zset(k).set(member, score); return 1; },
    zrange(k, min, max) { return [...zset(k)].filter(([, s]) => s >= min && s <= max).map(([m]) => m); },
    zrem(k, ...members) { members.forEach((m) => zset(k).delete(m)); return members.length; }
  };
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const HTML = Buffer.from('<html><script>alert(1)</script>');

test('folder names: emails kept, names slugged, other scripts hashed', () => {
  assert.equal(folderOf('  Yassin@Gmail.com '), 'yassin@gmail.com');
  assert.equal(folderOf('Zoé  Martin!'), 'zoe-martin');
  assert.equal(folderOf('../../etc'), 'etc');
  assert.match(folderOf('ياسين'), /^name-[0-9a-f]{10}$/);
  assert.equal(folderOf('ياسين'), folderOf('ياسين'));
  assert.equal(folderOf('   '), '');
});

test('codes are short and unguessable-looking', () => {
  const code = newUploadCode();
  assert.ok(isUploadCode(code));
  assert.equal(code.length, 8);
  assert.doesNotMatch(code, /[01lIoO]/);
  assert.ok(!isUploadCode('abc'));
  assert.ok(!isUploadCode('abcd/efg'));
});

test('an active link is returned again; an expired one renews into the same folder', async () => {
  const redis = fakeRedis();
  const t0 = Date.UTC(2026, 10, 30, 10);
  const first = await openLink(redis, { input: 'a@b.co', by: 'yassin' }, t0);
  assert.equal(first.reused, false);
  assert.equal(first.renewed, false);
  assert.equal(first.link.expiresAt, t0 + LINK_SECONDS * 1000);

  const again = await openLink(redis, { input: 'A@B.co' }, t0 + 60 * 60 * 1000);
  assert.equal(again.code, first.code);
  assert.equal(again.reused, true);

  const later = await openLink(redis, { input: 'a@b.co' }, t0 + LINK_SECONDS * 1000 + 1);
  assert.notEqual(later.code, first.code);
  assert.equal(later.reused, false);
  assert.equal(later.renewed, true);
  assert.equal(later.link.folder, first.link.folder);
});

test('reservations hold the per-file, per-link and file-count limits', async () => {
  const redis = fakeRedis();
  const { code, link } = await openLink(redis, { input: 'a@b.co' });
  assert.equal((await reserveUpload(redis, code, link, { contentType: 'image/svg+xml', size: 10 })).error, 'bad-type');
  assert.equal((await reserveUpload(redis, code, link, { contentType: 'text/html', size: 10 })).error, 'bad-type');
  assert.equal((await reserveUpload(redis, code, link, { contentType: 'image/jpeg', size: MAX_FILE_BYTES + 1 })).error, 'too-large');
  assert.equal((await reserveUpload(redis, code, link, { contentType: 'image/jpeg', size: 0 })).error, 'too-large');

  const a = await reserveUpload(redis, code, link, { contentType: 'image/jpeg', size: 25 * MB });
  const b = await reserveUpload(redis, code, link, { contentType: 'image/png', size: 25 * MB });
  assert.match(a.key, /^customer\/a@b\.co\/\d{8}-\d{6}-[a-zA-Z2-9]{6}\.jpg$/);
  assert.match(b.key, /\.png$/);
  assert.equal((await reserveUpload(redis, code, link, { contentType: 'image/jpeg', size: 1 })).error, 'link-full');
  assert.deepEqual(await linkUsage(redis, code), { bytes: MAX_LINK_BYTES, files: 2 });

  const many = fakeRedis();
  const other = await openLink(many, { input: 'many' });
  for (let i = 0; i < MAX_LINK_FILES; i++) assert.ok((await reserveUpload(many, other.code, other.link, { contentType: 'image/jpeg', size: 1 })).key);
  assert.equal((await reserveUpload(many, other.code, other.link, { contentType: 'image/jpeg', size: 1 })).error, 'too-many-files');
});

test('a pending upload is claimed once', async () => {
  const redis = fakeRedis();
  const { code, link } = await openLink(redis, { input: 'a@b.co' });
  const { key } = await reserveUpload(redis, code, link, { contentType: 'image/jpeg', size: 100 });
  assert.equal(await claimPending(redis, code, key), 100);
  assert.equal(await claimPending(redis, code, key), 0);
  assert.equal(await claimPending(redis, code, 'customer/a@b.co/other.jpg'), 0);
});

test('image sniffing goes by the bytes', () => {
  assert.equal(sniffImage(JPEG), 'image/jpeg');
  assert.equal(sniffImage(Buffer.from('89504e470d0a1a0a0000', 'hex')), 'image/png');
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'image/webp');
  assert.equal(sniffImage(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1')), 'image/heic');
  assert.equal(sniffImage(HTML), '');
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), '');
  assert.equal(sniffImage(Buffer.alloc(0)), '');
});

test('time left reads in hours and minutes', () => {
  assert.equal(timeLeft(Date.now() + (23 * 60 + 41) * 60000 + 30000), '23 h 41 min');
  assert.equal(timeLeft(Date.now() + 12 * 60000 + 30000), '12 min');
  assert.equal(timeLeft(Date.now() - 1), 'expired');
});

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
}

function fakeR2(objects) {
  return {
    deleted: [],
    async presignPut(key, type, { size }) { return 'https://r2.example/' + key + '?type=' + type + '&size=' + size; },
    async headObject(key) { return objects.has(key) ? { size: objects.get(key).length, contentType: 'image/jpeg' } : null; },
    async readStart(key, n) { return objects.get(key).subarray(0, n); },
    async deleteObject(key) { this.deleted.push(key); objects.delete(key); }
  };
}

async function call(redis, r2, body, posted = []) {
  const res = fakeRes();
  const req = { headers: {} };
  await handleCustomerUpload(req, res, body, {
    redis, r2, later: (p) => posted.push(p), rateLimit: async () => ({ success: true })
  });
  return res;
}

test('the page flow: link, file, done; bad files deleted and their room released', async () => {
  const redis = fakeRedis();
  const objects = new Map();
  const r2 = fakeR2(objects);
  const { code } = await openLink(redis, { input: 'a@b.co' });

  const info = await call(redis, r2, { action: 'customer-link', code });
  assert.equal(info.statusCode, 200);
  assert.equal(info.body.left_bytes, MAX_LINK_BYTES);
  assert.equal(info.headers['Cache-Control'], 'no-store');

  const file = await call(redis, r2, { action: 'customer-file', code, content_type: 'image/jpeg', size: JPEG.length });
  assert.equal(file.statusCode, 200);
  assert.match(file.body.put_url, /size=16$/);
  objects.set(file.body.key, JPEG);
  const posted = [];
  const done = await call(redis, r2, { action: 'customer-done', code, key: file.body.key }, posted);
  assert.equal(done.statusCode, 200);
  assert.equal(posted.length, 1);
  assert.equal((await call(redis, r2, { action: 'customer-done', code, key: file.body.key })).statusCode, 400);

  const bad = await call(redis, r2, { action: 'customer-file', code, content_type: 'image/png', size: HTML.length });
  objects.set(bad.body.key, HTML);
  const rejected = await call(redis, r2, { action: 'customer-done', code, key: bad.body.key });
  assert.equal(rejected.statusCode, 422);
  assert.deepEqual(r2.deleted, [bad.body.key]);
  assert.deepEqual(await linkUsage(redis, code), { bytes: JPEG.length, files: 1 });

  const lost = await call(redis, r2, { action: 'customer-file', code, content_type: 'image/jpeg', size: 10 });
  assert.equal((await call(redis, r2, { action: 'customer-done', code, key: lost.body.key })).statusCode, 404);
  assert.deepEqual(await linkUsage(redis, code), { bytes: JPEG.length, files: 1 });
});

test('unknown and expired codes upload nothing', async () => {
  const redis = fakeRedis();
  const r2 = fakeR2(new Map());
  assert.equal((await call(redis, r2, { action: 'customer-link', code: 'zzzzzzzz' })).statusCode, 410);
  assert.equal((await call(redis, r2, { action: 'customer-link' })).statusCode, 400);
  const { code } = await openLink(redis, { input: 'old' }, Date.now() - LINK_SECONDS * 1000 - 1);
  assert.equal((await call(redis, r2, { action: 'customer-file', code, content_type: 'image/jpeg', size: 1 })).statusCode, 410);
});

test('/btk upload makes a link, then returns the same one with its time left', async () => {
  process.env.STORE_URL = 'https://shop.example';
  const redis = fakeRedis();
  const deps = {
    redis,
    r2Configured: () => true,
    appendRows: async () => true,
    customerOfEmail: async () => '123456789',
    later: () => {},
    now: () => new Date()
  };
  const admin = { member: { permissions: '8', user: { username: 'yassin' } } };
  const ask = async () => (await respond({ type: 2, data: { name: 'btk', options: [{ name: 'upload', options: [{ name: 'who', value: 'a@b.co' }] }] }, ...admin }, deps)).data;

  const first = await ask();
  const url = first.embeds[0].description.match(/https:\S+/)[0];
  assert.match(url, /^https:\/\/shop\.example\/pages\/upload\?c=[a-zA-Z2-9]{8}$/);
  assert.match(first.embeds[0].title, /^📤 Upload link for a@b\.co/);
  assert.ok(first.embeds[0].fields.some((f) => f.name === 'Time left' && /^24 h 0 min/.test(f.value)));
  assert.ok(first.embeds[0].fields.some((f) => f.name === 'Shopify customer'));

  const second = await ask();
  assert.equal(second.embeds[0].description.match(/https:\S+/)[0], url);
  assert.match(second.embeds[0].title, /still active/);

  const guest = await respond({ type: 2, data: { name: 'btk', options: [{ name: 'upload', options: [{ name: 'who', value: 'x' }] }] }, member: { permissions: '0' } }, deps);
  assert.match(guest.data.content, /Only server admins/);
});

test('the Expire link button ends the link and redraws its card', async () => {
  process.env.STORE_URL = 'https://shop.example';
  const redis = fakeRedis();
  const rows = [];
  const deps = {
    redis,
    r2Configured: () => true,
    appendRows: async (tab, r) => { rows.push(...r); return true; },
    customerOfEmail: async () => '',
    later: () => {},
    now: () => new Date()
  };
  const admin = { member: { permissions: '8', user: { username: 'yassin' } } };
  const made = (await respond({ type: 2, data: { name: 'btk', options: [{ name: 'upload', options: [{ name: 'who', value: 'a@b.co' }] }] }, ...admin }, deps)).data;
  const button = made.components[0].components.find((b) => b.label === 'Expire link');
  assert.equal(button.label, 'Expire link');
  const linkCode = button.custom_id.split(':')[2];

  const guest = await respond({ type: 3, data: { custom_id: button.custom_id }, member: { permissions: '0' } }, deps);
  assert.match(guest.data.content, /Only server admins/);
  assert.ok(isActive(await readLink(redis, linkCode)));

  const pressed = await respond({ type: 3, data: { custom_id: button.custom_id }, ...admin }, deps);
  assert.equal(pressed.type, 7);
  assert.match(pressed.data.embeds[0].title, /^⛔ Upload link expired for a@b\.co/);
  assert.deepEqual(pressed.data.components[0].components.map((b) => b.label), ['Photos']);
  assert.ok(rows.some((r) => r.Event === 'Link expired'));
  assert.equal((await call(redis, fakeR2(new Map()), { action: 'customer-link', code: linkCode })).statusCode, 410);

  const again = await respond({ type: 3, data: { custom_id: button.custom_id }, ...admin }, deps);
  assert.match(again.data.embeds[0].title, /expired/);
  assert.equal(rows.filter((r) => r.Event === 'Link expired').length, 1);

  const renewed = await openLink(redis, { input: 'a@b.co' });
  assert.notEqual(renewed.code, linkCode);
  assert.equal(renewed.renewed, true);
});

test('Extend 24h adds a day, up to 3 days ahead', async () => {
  const redis = fakeRedis();
  const t0 = Date.UTC(2026, 11, 1, 10);
  const { code, link } = await openLink(redis, { input: 'a@b.co' }, t0);
  const one = await extendLink(redis, code, 'yassin', t0);
  assert.equal(one.link.expiresAt, link.expiresAt + LINK_SECONDS * 1000);
  assert.equal(one.link.extendedBy, 'yassin');
  const two = await extendLink(redis, code, 'yassin', t0);
  assert.equal(two.link.expiresAt, t0 + MAX_AHEAD_SECONDS * 1000);
  assert.equal((await extendLink(redis, code, 'yassin', t0)).added, 0);
  await expireLink(redis, code, 'yassin', t0 + 1000);
  assert.equal(await extendLink(redis, code, 'yassin', t0 + 2000), null);
});

test('the daily reminder lists each unused expired link once, not ones ended by hand', async () => {
  const redis = fakeRedis();
  const t0 = Date.UTC(2026, 11, 1, 10);
  const unused = await openLink(redis, { input: 'quiet@b.co', by: 'yassin' }, t0);
  const used = await openLink(redis, { input: 'busy@b.co' }, t0);
  await reserveUpload(redis, used.code, used.link, { contentType: 'image/jpeg', size: 10 }, t0);
  const ended = await openLink(redis, { input: 'ended@b.co' }, t0);
  await expireLink(redis, ended.code, 'yassin', t0 + 1000);
  const later = await openLink(redis, { input: 'later@b.co' }, t0 + LINK_SECONDS * 1000);

  const after = t0 + LINK_SECONDS * 1000 + 1;
  const due = await unusedExpired(redis, after);
  assert.deepEqual(due.map((d) => d.code), [unused.code]);
  assert.deepEqual(await unusedExpired(redis, after), []);
  assert.deepEqual((await unusedExpired(redis, after + LINK_SECONDS * 1000)).map((d) => d.code), [later.code]);

  const message = reminderMessage(due[0]);
  assert.match(message.embeds[0].title, /^⏰ Link expired with no photos/);
  assert.deepEqual(message.thread, { key: 'quiet@b.co', name: 'quiet@b.co' });
});

test('folder photos come newest first', async () => {
  const list = async (prefix) => {
    assert.equal(prefix, 'customer/a@b.co/');
    return [{ key: prefix + 'old.jpg', size: 1, at: 1 }, { key: prefix + 'new.jpg', size: 2, at: 3 }, { key: prefix + 'mid.heic', size: 3, at: 2 }];
  };
  assert.deepEqual((await folderPhotos(list, 'a@b.co')).map((p) => p.key.split('/').pop()), ['new.jpg', 'mid.heic', 'old.jpg']);
});

test('upload card buttons: extend and photos; the customer card makes a link by email', async () => {
  process.env.STORE_URL = 'https://shop.example';
  const redis = fakeRedis();
  const rows = [];
  const deps = {
    redis,
    r2Configured: () => true,
    appendRows: async (tab, r) => { rows.push(...r); return true; },
    customerOfEmail: async () => '',
    emailOfCustomer: async (id) => (id === '42' ? 'Kid@Parent.co' .toLowerCase() : ''),
    listObjects: async (prefix) => [{ key: prefix + '20261201-100000-aaaaaa.jpg', size: 2 * MB, at: Date.now() }],
    publicUrl: (key) => 'https://r2.example/' + key,
    later: () => {},
    now: () => new Date()
  };
  const admin = { member: { permissions: '8', user: { username: 'yassin' } } };
  const guest = { member: { permissions: '0' } };
  const made = (await respond({ type: 2, data: { name: 'btk', options: [{ name: 'upload', options: [{ name: 'who', value: 'a@b.co' }] }] }, ...admin }, deps)).data;
  const [extend, photos, expire] = made.components[0].components;
  assert.deepEqual([extend.label, photos.label, expire.label], ['Extend 24h', 'Photos', 'Expire link']);

  assert.match((await respond({ type: 3, data: { custom_id: extend.custom_id }, ...guest }, deps)).data.content, /Only server admins/);
  const longer = await respond({ type: 3, data: { custom_id: extend.custom_id }, ...admin }, deps);
  assert.equal(longer.type, 7);
  assert.ok(longer.data.embeds[0].fields.some((f) => f.name === 'Expires' && /extended by yassin/.test(f.value)));
  assert.ok(rows.some((r) => r.Event === 'Link extended'));

  assert.match((await respond({ type: 3, data: { custom_id: photos.custom_id }, ...guest }, deps)).data.content, /Only server admins/);
  const listed = (await respond({ type: 3, data: { custom_id: photos.custom_id }, ...admin }, deps)).data;
  assert.equal(listed.flags, 64);
  assert.match(listed.embeds[0].title, /^🖼️ 1 photos from a@b\.co/);
  assert.match(listed.embeds[0].description, /\[20261201-100000-aaaaaa\.jpg\]\(https:\/\/r2\.example\/customer\/a@b\.co\/20261201-100000-aaaaaa\.jpg\) · 2(\.0)? MB/);

  const ended = await respond({ type: 3, data: { custom_id: expire.custom_id }, ...admin }, deps);
  assert.deepEqual(ended.data.components[0].components.map((b) => b.label), ['Photos']);

  const card = customerMessage({ id: 'V-ABCDEFGH', info: { customer: '42' }, steps: [] });
  assert.ok(card.components.at(-1).components.some((b) => b.custom_id === 'btk:uplmake:V-ABCDEFGH'));
});
