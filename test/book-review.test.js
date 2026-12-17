// The book review page (lib/book/review.js) and its actions in lib/book/job.js,
// with every paid call faked.

import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

process.env.R2_PUBLIC_BASE_URL = 'https://r2.example';
process.env.CRON_SECRET = 'test-secret';
const { units } = await import('../lib/book/spec.js');
const { readPlan } = await import('../lib/book/plan.js');
const { fixPrompt } = await import('../lib/book/art.js');
const { reviewToken, verifyReviewToken, reviewUrl } = await import('../lib/book/review-link.js');
const {
  Status, UNITS, approvePages, backKey, bookKey, deleteUpload, imagesMessage, pickVersion, pickWrap, printWidth, queueFix, queueUpscale, queueWrapFix, reopenPages, replaceUnit, replaceWrap, runStep, upscaleFactor
} = await import('../lib/book/job.js');
const { renderReview, handler } = await import('../lib/book/review.js');

function memoryRedis() {
  const kv = new Map();
  const z = new Map();
  return {
    async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : null; },
    async set(k, v, o = {}) { if (o.nx && kv.has(k)) return null; kv.set(k, structuredClone(v)); return 'OK'; },
    async del(k) { kv.delete(k); },
    async zadd(k, { score, member }) { if (!z.has(k)) z.set(k, new Map()); z.get(k).set(member, score); },
    async zrem(k, m) { if (z.has(k)) z.get(k).delete(m); },
    async zrange(k, min, max) { return [...(z.get(k) || new Map())].filter(([, s]) => s >= min && s <= max).map(([m]) => m); }
  };
}

const solid = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#88aacc' } }).jpeg().toBuffer();
const noop = async () => {};

const ITEM = {
  item_id: '01', product_title: 'Moon Garden', child_name: 'Mia <b>', language: 'English', binding: 'Hardcover',
  assets: { child_photo: 'https://r2.example/photos/mia.jpg', front_cover: 'https://r2.example/previews/mia.jpg', interior_reference: 'https://cdn.example/inside.png' }
};

function plan() {
  return readPlan({
    title: 'Mia and the Moon Garden', hero_look: 'yellow raincoat', companions: [],
    units: units().filter((u) => u.kind !== 'back').map((u) => ({ id: u.id, text: 'Text ' + u.id, scene: 'Scene ' + u.id })),
    back_cover: { scene: 'A quiet garden.' }
  });
}

async function storedBook(redis) {
  const key = bookKey('555', '01');
  const art = Object.fromEntries(UNITS.map((u) => [u.id, 'books/x/01/' + u.id + '.jpg']));
  await redis.set(key, {
    orderId: '555', number: 'BTK-1047', itemId: '01', item: ITEM, binding: 'hardcover', status: Status.images, plan: plan(), art,
    flags: { s04: 'misspelt' }, hires: { s04: 'books/x/01/hires/s04.jpg' }, folder: 'books/x/01/', cost: 2, history: [], wrapKey: 'books/x/01/wrap.jpg'
  });
  return key;
}

// Gelato's documented hardcover response (as in book.test.js).
const HARDCOVER = {
  pagesCount: 38, measureUnit: 'mm',
  wraparoundInsideSize: { width: 468, height: 325, left: 0, top: 0, thickness: 17 },
  wraparoundEdgeSize: { width: 434, height: 291, left: 17, top: 17, thickness: 3 },
  contentBackSize: { width: 203, height: 285, left: 20, top: 20 },
  jointBackSize: { width: 8, height: 285, left: 223, top: 20 },
  spineSize: { width: 6, height: 285, left: 231, top: 20 },
  jointFrontSize: { width: 8, height: 285, left: 237, top: 20 },
  contentFrontSize: { width: 203, height: 285, left: 245, top: 20 }
};

function fakeRes() {
  return { headers: {}, code: 0, body: null, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
}

test('review links are signed per book and expire', () => {
  const t = reviewToken('555', '01', { now: 0 });
  assert.ok(verifyReviewToken('555', '01', t, { now: 1000 }));
  assert.ok(!verifyReviewToken('555', '02', t, { now: 1000 }), 'tied to its book');
  assert.ok(!verifyReviewToken('555', '01', t, { now: 31 * 86400 * 1000 }), 'expires after 30 days');
  assert.ok(!verifyReviewToken('555', '01', t.slice(0, -2) + 'xx', { now: 1000 }));
  assert.match(reviewUrl({ orderId: '555', itemId: '01' }), /^https:\/\/api\.booktokids\.com\/review\/555\/01\?t=\d+\.[\w-]+$/);
});

test('a redraw keeps the page and changes only what the note asks', () => {
  const p = fixPrompt(4, ' make her smile ');
  assert.match(p, /reference image 4 is the current version/);
  assert.ok(p.includes('"""\nmake her smile\n"""'));
});

test('a page redrawn with a note becomes the current version', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  assert.match(imagesMessage(await redis.get(key)).content, /Failing the automatic check: pages 4–5/);

  const kicked = [];
  await queueFix(redis, key, 's04', 'fix the spelling of moon', 'tester', { kick: async (k) => kicked.push(k) });
  await assert.rejects(queueFix(redis, key, 's04', 'again', 'tester', { kick: noop }), /already being redrawn/);
  await assert.rejects(queueFix(redis, key, 'zz', 'x', 'tester', { kick: noop }), /Unknown page/);
  await assert.rejects(queueFix(redis, key, 'p01', '   ', 'tester', { kick: noop }), /Write what to change/);
  await assert.rejects(approvePages(redis, key, 'tester', { kick: noop, progress: noop }), /Wait for the redraws/);
  await assert.rejects(queueFix(redis, key, 'p01', 'brighter', 'tester', { kick: async () => { throw new Error('qstash-500'); } }), /could not start/);
  assert.deepEqual((await redis.get(key)).fixes.map((f) => f.unit), ['s04'], 'a redraw that could not start is not left queued');
  assert.deepEqual(kicked, [key]);

  const fixes = [];
  const deps = {
    fix: async (_item, _plan, unit, _shown, currentUrl, note) => { fixes.push([unit.id, currentUrl, note]); return { jpeg: await solid(400, 200), cost: 0.2 }; },
    check: async () => ({ ok: true, problems: '' }),
    put: noop, kick: noop, progress: noop, now: () => 5000
  };
  assert.equal(await runStep(redis, key, deps), Status.images);
  const book = await redis.get(key);
  assert.deepEqual(fixes, [['s04', 'https://r2.example/books/x/01/s04.jpg', 'fix the spelling of moon']]);
  assert.equal(book.fixes.length, 0);
  assert.deepEqual(book.versions.s04.map((v) => v.source), ['drawn', 'fix']);
  assert.equal(book.art.s04, book.versions.s04[1].key);
  assert.ok(!book.flags.s04, 'the redraw passed the check');
  assert.ok(!book.hires.s04, 'a new version is upscaled again');
  assert.ok(Math.abs(book.cost - 2.2) < 1e-9);

  // A failed redraw shows on the page and can be tried again.
  await queueFix(redis, key, 'p01', 'brighter', 'tester', { kick: noop });
  await runStep(redis, key, { ...deps, fix: async () => { throw new Error('openai-500'); } });
  const failed = await redis.get(key);
  assert.equal(failed.fixErrors.p01, 'openai-500');
  assert.equal(failed.fixes.length, 0);
  assert.equal(failed.art.p01, 'books/x/01/p01.jpg');
});

test('a replacement is cut to the page and an earlier version can come back', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  const puts = new Map();
  const back = UNITS.find((u) => u.id === 'back');
  const big = await sharp({ create: { width: printWidth(back), height: 3000, channels: 3, background: '#123456' } }).png().toBuffer();
  await replaceUnit(redis, key, 'back', big, 'tester', { check: async () => ({ ok: false, problems: 'words found' }), put: async (k, b) => puts.set(k, b) });
  let book = await redis.get(key);
  const up = book.versions.back[1];
  const meta = await sharp(puts.get(up.key)).metadata();
  assert.equal(meta.width, meta.height, 'cut square');
  assert.ok(up.printReady, 'wide enough to print without upscaling');
  assert.equal(book.hires.back, up.key);
  assert.equal(book.flags.back, 'words found');
  assert.ok(!book.wrapKey, 'the cover wrap is painted again');
  await assert.rejects(replaceUnit(redis, key, 'p01', Buffer.from('not an image'), 'tester', { check: async () => ({ ok: true }), put: noop }), /not an image/);

  await pickVersion(redis, key, 'back', book.versions.back[0].key);
  book = await redis.get(key);
  assert.equal(book.art.back, 'books/x/01/back.jpg');
  assert.ok(!book.hires.back);
  await assert.rejects(pickVersion(redis, key, 'back', 'books/other.jpg'), /gone/);

  // Uploads not in use can be deleted; drawn ones and the one in use cannot.
  const removed = [];
  const del = async (k) => removed.push(k);
  await assert.rejects(deleteUpload(redis, key, 'back', book.versions.back[0].key, { del }), /Only your own uploads/);
  await pickVersion(redis, key, 'back', up.key);
  await assert.rejects(deleteUpload(redis, key, 'back', up.key, { del }), /in use/);
  await pickVersion(redis, key, 'back', book.versions.back[0].key);
  await deleteUpload(redis, key, 'back', up.key, { del });
  assert.deepEqual(removed, [up.key]);
  assert.deepEqual((await redis.get(key)).versions.back.map((v) => v.source), ['drawn']);
  await replaceUnit(redis, key, 'back', big, 'tester', { check: async () => ({ ok: false, problems: 'words found' }), put: async (k, b) => puts.set(k, b) });
  await pickVersion(redis, key, 'back', book.versions.back[0].key);
  book = await redis.get(key);

  const html = renderReview(book, 'tok');
  assert.match(html, /Approve pages and build the PDF/);
  assert.match(html, /Review one by one/);
  const data = JSON.parse(/<script type="application\/json" id="book-data">([^<]*)<\/script>/.exec(html)[1]);
  assert.equal(data.units.length, 18);
  assert.deepEqual(data.units.find((u) => u.id === 'back').versions.map((v) => [v.source, v.current]), [['Drawn', true], ['Your image', false]]);
  assert.equal(data.units.find((u) => u.id === 's04').flag, 'misspelt');
  const sneaky = renderReview({ ...book, flags: { p01: '</script><script>alert(1)</script>' } }, 'tok');
  assert.ok(!sneaky.includes('</script><script>alert(1)'), 'page data cannot close its script tag');
  assert.ok(html.includes('Mia &lt;b&gt;') && !html.includes('Mia <b>'), 'text is escaped');

  await approvePages(redis, key, 'tester', { kick: noop, progress: noop });
  book = await redis.get(key);
  assert.equal(book.status, Status.building);
  assert.equal(book.history.at(-1).status, Status.building);
  await assert.rejects(queueFix(redis, key, 's04', 'x', 'tester', { kick: noop }), /only be changed/);
  await redis.set(key, { ...book, status: Status.review });
  await reopenPages(redis, key, { progress: noop });
  assert.equal((await redis.get(key)).status, Status.images);
});

test('the page answers only signed links and refuses bad actions', async () => {
  const redis = memoryRedis();
  await storedBook(redis);
  const denied = fakeRes();
  await handler({ method: 'GET', query: { order: '555', item: '01', t: 'bad' }, headers: {} }, denied, { redis });
  assert.equal(denied.code, 401);

  const ok = fakeRes();
  await handler({ method: 'GET', query: { order: '555', item: '01', t: reviewToken('555', '01') }, headers: {} }, ok, { redis });
  assert.equal(ok.code, 200);
  assert.equal(ok.headers['X-Robots-Tag'], 'noindex, nofollow');
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  assert.match(ok.body, /BTK-1047 · book 01/);

  const posted = fakeRes();
  await handler({ method: 'POST', query: { order: '555', item: '01' }, headers: { 'content-type': 'application/json' }, body: { t: reviewToken('555', '01'), action: 'fix', unit: 'p01', note: '' } }, posted, { redis });
  assert.equal(posted.code, 409);
  assert.match(posted.body.error, /Write what to change/);

  const tooBig = fakeRes();
  await handler({ method: 'POST', query: { order: '555', item: '01', t: reviewToken('555', '01'), unit: 'p01' }, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(4500001) }, tooBig, { redis });
  assert.equal(tooBig.code, 413);
});

test('while the PDF waits for approval the covers show and a page change reopens the check', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  await redis.set(key, { ...(await redis.get(key)), status: Status.review, frontKey: 'books/x/01/hires/front.jpg', pdfKey: 'books/x/01/a.pdf', pdfPages: 35 });

  const html = renderReview(await redis.get(key), 'tok');
  const data = JSON.parse(/<script type="application\/json" id="book-data">([^<]*)<\/script>/.exec(html)[1]);
  assert.ok(data.editable);
  assert.deepEqual([data.units[0].id, data.units.at(-1).id, data.units.length], ['front', 'wrap', 20]);
  assert.ok(data.units[0].cover && !data.units[0].versions.length);
  assert.match(html, /data-open="front"/);
  assert.match(html, /Approve and send to Gelato/);
  assert.equal(data.minDpi, 300);
  const spread = data.units.find((u) => u.id === 's04');
  assert.equal(Math.round(2 * 206 * spread.perPx * 1000) / 1000, 25.4, 'a spread prints two pages wide');
  assert.equal(data.units.find((u) => u.id === 'front').printFile, true);
  assert.doesNotMatch(html, /Approve pages and build the PDF/);

  await queueFix(redis, key, 's04', 'fix the spelling', 'tester', { kick: noop });
  const book = await redis.get(key);
  assert.equal(book.status, Status.images);
  assert.equal(book.fixes[0].unit, 's04');

  await redis.set(key, { ...book, status: Status.building, fixes: [] });
  await assert.rejects(pickVersion(redis, key, 's04', 'books/x/01/s04.jpg'), /checked or approved/);
});

test('a book can go back to the page check while its PDF is built or waits for approval', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  const stored = await redis.get(key);
  await redis.set(key, { ...stored, status: Status.review, pdfKey: 'books/x/01/a.pdf', pdfPages: 35 });
  assert.match(renderReview(await redis.get(key), 'tok'), /data-act="reopen">Back to Check pages/);

  // Mid-build the request waits for the running step, which keeps its work.
  await redis.set(key, { ...stored, status: Status.building });
  assert.match(renderReview(await redis.get(key), 'tok'), /data-act="reopen">Back to Check pages/);
  const kicked = [];
  await reopenPages(redis, key, { progress: noop, kick: async (k) => kicked.push(k) });
  assert.deepEqual([(await redis.get(key)).status, kicked], [Status.building, [key]]);
  assert.match(renderReview(await redis.get(key), 'tok', { goingBack: true }), /Going back to Check pages/);
  let built = 0;
  const deps = { upscale: async () => { built++; return { jpeg: await solid(10, 10), cost: 0.02 }; }, put: noop, progress: noop, kick: noop, card: noop };
  assert.equal(await runStep(redis, key, deps), Status.images);
  assert.equal(built, 0, 'a pending request stops the build before the next step');
  assert.equal(await redis.get(backKey(key)), null);

  // A request made during a step applies when that step ends.
  await redis.set(key, { ...stored, status: Status.building });
  const during = { ...deps, upscale: async () => { await redis.set(backKey(key), 1); return deps.upscale(); } };
  assert.equal(await runStep(redis, key, during), Status.images);
  const after = await redis.get(key);
  assert.ok(Object.keys(after.hires || {}).length, 'the upscaled pages are kept for the next build');

  await redis.set(backKey(key), 1);
  await approvePages(redis, key, 'tester', { kick: noop, progress: noop });
  assert.equal(await redis.get(backKey(key)), null, 'approving the pages again drops an old request');
});

test('the cover wrap can be painted again, replaced or switched back while the PDF waits for approval', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  await redis.set(key, { ...(await redis.get(key)), status: Status.images });
  await assert.rejects(queueWrapFix(redis, key, 'darker spine', 'tester', { kick: noop, progress: noop }), /once the PDF is built/);

  await redis.set(key, { ...(await redis.get(key)), status: Status.review });
  await assert.rejects(queueWrapFix(redis, key, ' ', 'tester', { kick: noop, progress: noop }), /Write what to change/);
  await queueWrapFix(redis, key, 'darker spine', 'tester', { kick: noop, progress: noop });
  let book = await redis.get(key);
  assert.equal(book.status, Status.building);
  assert.equal(book.wrapNote, 'darker spine');
  assert.ok(!book.wrapKey, 'painted again at the next build');
  assert.deepEqual(book.versions.wrap.map((v) => v.key), ['books/x/01/wrap.jpg'], 'the old wrap is kept');
  let data = JSON.parse(/id="book-data">([^<]*)<\/script>/.exec(renderReview(book, 'tok'))[1]);
  const shown = data.units.find((u) => u.id === 'wrap');
  assert.equal(shown.fixing, 'darker spine');
  assert.ok(shown.locked);

  // A failed start puts the wrap and the approval step back.
  await redis.set(key, { ...book, status: Status.review, wrapKey: 'books/x/01/wrap.jpg', wrapNote: undefined });
  await assert.rejects(queueWrapFix(redis, key, 'x', 'tester', { kick: async () => { throw new Error('down'); }, progress: noop }), /could not start/);
  book = await redis.get(key);
  assert.equal(book.status, Status.review);
  assert.equal(book.wrapKey, 'books/x/01/wrap.jpg');

  const puts = new Map();
  const load = async () => solid(400, 200);
  await replaceWrap(redis, key, await solid(1000, 1000), 'tester', { load, put: async (k, b) => puts.set(k, b), kick: noop, progress: noop });
  book = await redis.get(key);
  const meta = await sharp(puts.get(book.wrapKey)).metadata();
  assert.deepEqual([meta.width, meta.height], [400, 200], 'cut to the wrap size');
  assert.equal(book.status, Status.building);
  assert.deepEqual(book.versions.wrap.map((v) => v.source), ['drawn', 'upload']);

  await redis.set(key, { ...book, status: Status.review });
  await pickWrap(redis, key, 'books/x/01/wrap.jpg', { kick: noop, progress: noop });
  book = await redis.get(key);
  assert.equal(book.wrapKey, 'books/x/01/wrap.jpg');
  assert.equal(book.status, Status.building);
  await redis.set(key, { ...book, status: Status.review });
  await assert.rejects(pickWrap(redis, key, 'books/other.jpg', { kick: noop, progress: noop }), /gone/);

  data = JSON.parse(/id="book-data">([^<]*)<\/script>/.exec(renderReview(await redis.get(key), 'tok'))[1]);
  const wrap = data.units.find((u) => u.id === 'wrap');
  assert.ok(!wrap.locked);
  assert.deepEqual(wrap.versions.map((v) => [v.source, v.current]), [['Drawn', true], ['Your image', false]]);
});

test('choosing another version drops the old print resolution until the next build', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  const book = await redis.get(key);
  await redis.set(key, { ...book, dpi: { s04: 287, s06: 310 }, versions: { s04: [{ key: 'books/x/01/s04.jpg', source: 'drawn', ok: true }, { key: 'books/x/01/s04-b.jpg', source: 'upload', ok: true, by: 'review page', at: 5, width: 5000 }] } });
  await pickVersion(redis, key, 's04', 'books/x/01/s04-b.jpg');
  const after = await redis.get(key);
  assert.deepEqual(after.dpi, { s06: 310 });
  const data = JSON.parse(/id="book-data">([^<]*)<\/script>/.exec(renderReview(after, 'tok'))[1]);
  const u = data.units.find((x) => x.id === 's04');
  assert.equal(u.pdfDpi, 0);
  assert.deepEqual(u.versions.map((v) => [v.source, v.by, v.at, v.current]), [['Drawn', '', 0, false], ['Your image', 'review page', 5, true]]);
});

test('before the build a page is upscaled at once into a version the build keeps', async () => {
  const redis = memoryRedis();
  const key = await storedBook(redis);
  const opts = { load: async () => solid(1500, 750), dims: async () => ({}), kick: noop, progress: noop, configured: true };

  await assert.rejects(queueUpscale(redis, key, 's04', 'tester', { ...opts, kick: async () => { throw new Error('down'); } }), /could not start/);
  assert.deepEqual((await redis.get(key)).fixes, []);

  assert.deepEqual(await queueUpscale(redis, key, 's04', 'tester', opts), { factor: 3.4, built: false });
  let book = await redis.get(key);
  assert.equal(book.status, Status.images);
  assert.equal(book.fixes[0].upscale, 3.4);
  await assert.rejects(queueUpscale(redis, key, 's04', 'tester', opts), /already being/);
  let page = JSON.parse(/id="book-data">([^<]*)<\/script>/.exec(renderReview(book, 'tok'))[1]).units.find((x) => x.id === 's04');
  assert.equal(page.upscaling, 3.4);

  const calls = [];
  await runStep(redis, key, { upscale: async (url, o) => { calls.push([url, o]); return { jpeg: await solid(10, 10), cost: 0.02 }; }, put: noop, progress: noop, kick: noop });
  assert.deepEqual(calls, [['https://r2.example/books/x/01/s04.jpg', { factor: 3.4 }]]);
  book = await redis.get(key);
  const v = book.versions.s04.at(-1);
  assert.equal(v.source, 'upscale');
  assert.equal(book.art.s04, v.key);
  assert.equal(book.hires.s04, v.key, 'the build uses it as it is');
  assert.equal(book.fixes.length, 0);
  assert.ok(book.cost >= 0.02);
});

test('an image under 300 dpi can be upscaled on request, and the build uses that factor', async () => {
  assert.equal(upscaleFactor(2048, 5528), 2.8);
  assert.equal(upscaleFactor(4000, 4866), 1.3);
  assert.equal(upscaleFactor(500, 4866), 4);

  const redis = memoryRedis();
  const key = await storedBook(redis);
  const all = Object.fromEntries(UNITS.map((u) => [u.id, 'books/x/01/hires/' + u.id + '.jpg']));
  await redis.set(key, { ...(await redis.get(key)), status: Status.review, hires: all, dpi: { s04: 287 }, frontReady: true, frontKey: 'books/x/01/hires/front.jpg', wrapKey: 'books/x/01/hires/wrap.jpg' });
  const opts = (width) => ({ load: async () => solid(width, Math.round(width / 2)), dims: async () => ({}), kick: noop, progress: noop, configured: true });

  await assert.rejects(queueUpscale(redis, key, 's04', 'tester', { ...opts(1500), configured: false }), /not set up/);
  await assert.rejects(queueUpscale(redis, key, 's04', 'tester', opts(5000)), /already wide enough/);

  // A failed start leaves the built book as it was.
  await assert.rejects(queueUpscale(redis, key, 's04', 'tester', { ...opts(1500), kick: async () => { throw new Error('down'); } }), /could not start/);
  let book = await redis.get(key);
  assert.equal(book.status, Status.review);
  assert.equal(book.hires.s04, 'books/x/01/hires/s04.jpg');
  assert.equal(book.dpi.s04, 287);

  const out = await queueUpscale(redis, key, 's04', 'tester', opts(1500));
  book = await redis.get(key);
  assert.deepEqual(out, { factor: 3.4, built: true });
  assert.equal(book.status, Status.building);
  assert.equal(book.upscale.s04, 3.4);
  assert.ok(!book.hires.s04 && !book.dpi.s04);

  const calls = [];
  await runStep(redis, key, { upscale: async (url, o) => { calls.push([url, o]); return { jpeg: await solid(10, 10), cost: 0.02 }; }, put: noop, progress: noop, kick: noop, card: noop, imagesCard: noop });
  assert.deepEqual(calls, [['https://r2.example/books/x/01/s04.jpg', { factor: 3.4 }]]);
  assert.equal((await redis.get(key)).hires.s04, 'books/x/01/hires/s04.jpg');

  // The wrap is upscaled again from its painted copy.
  await redis.set(key, { ...(await redis.get(key)), status: Status.review });
  const loaded = [];
  await queueUpscale(redis, key, 'wrap', 'tester', { ...opts(2048), load: async (u) => { loaded.push(u); return solid(2048, 1024); }, dims: async () => HARDCOVER });
  book = await redis.get(key);
  assert.deepEqual(loaded, ['https://r2.example/books/x/01/wrap.jpg']);
  assert.equal(book.wrapUpscale.base, 'books/x/01/wrap.jpg');
  assert.ok(book.wrapUpscale.factor > 2.5);
  assert.equal(book.status, Status.building);
});
