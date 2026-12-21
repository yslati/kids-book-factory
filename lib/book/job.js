// Makes each ordered book, one short step per function call so it fits the
// Hobby plan: plan the story, draw the 18 units in story order (each checked
// for wording and artwork faults, redrawn up to MAX_REDRAWS times), stop for
// the team to check the pages on the review page (lib/book/review.js: redraw
// with a note, replace, pick an earlier version), build the print PDF, then
// wait for an admin's Approve, which sends the order's books to Gelato
// together (lib/book/gelato.js).
//
// State lives in Redis (kbf:book:<orderId>:<itemId>, the order's address in
// kbf:bookorder:<orderId>); artwork and PDFs in R2 under books/, behind a
// random token. Each step calls the next through POST /api/cron/book
// (lib/cron/book.js), which answers once the step is done, so QStash tries a
// step that died again, then has the book stopped with a Retry card. The daily
// cron restarts a book whose next step was never queued. The theme setting
// book_automation (automationOn) decides whether orders start books.

import { randomBytes } from 'node:crypto';
import { editDiscordMessage, postToDiscord } from '../discord.js';
import { orderNumber, orderSheet, productDetails, withPhotos } from '../order-feed.js';
import { bookUrl, deleteObject, publicUrl, putObject } from '../r2.js';
import sharp from 'sharp';
import { checkPage, cutToUnit, drawUnit, fixUnit } from './art.js';
import { paintWrap, printCover } from './cover.js';
import { planOf, pollPlan, startEdit, startPlan } from './plan.js';
import { upscaleConfigured, upscaleImage } from './upscale.js';
import { PAGE_MM, bindingOf, coverLayout, px, trimOf, unitLabel, units } from './spec.js';
import { reviewUrl } from './review-link.js';
import { MIN_DPI, bookPdf, contactSheet, coverFaces } from './pdf.js';
import { coverDimensions, createOrder, deleteDraft, getOrder, orderStatuses, productUid } from './gelato.js';
import { SHIPPED, addTracking, markInProgress, trackingOf } from './order-status.js';
import { retagOrder } from '../order-tags.js';

export const BOOK_KEY = 'kbf:book:';
export const ORDER_KEY = 'kbf:bookorder:';
const INDEX_KEY = 'kbf:books';
// A reviewer's request to leave the PDF build and go back to the page check.
// Kept beside the book, since a running build step saves its own copy of it.
export const backKey = (key) => key + ':back';
// Gelato order id → Shopify order id, and the Gelato orders still without tracking.
export const GELATO_KEY = 'kbf:gelato:';
const UNTRACKED_KEY = 'kbf:gelato:untracked';
// An untracked Gelato order is dropped after this (a draft never submitted).
const UNTRACKED_MS = 30 * 24 * 3600 * 1000;
// Longer than a step can run (300 s), so a dead step's lock frees itself.
export const LOCK_MS = 310000;
const TTL_S = 180 * 24 * 3600;
export const MAX_REDRAWS = 2;
// Artworks upscaled side by side in one step (about a minute each on fal).
const UPSCALE_BATCH = 6;
const MAX_FAILS = 3;
const STALL_MS = 20 * 60 * 1000;
// A failed step waits RETRY_MS × its failure count before trying again (OpenAI
// rate limits when several books draw at once), within the step's 300 s.
const RETRY_MS = 20000;
const STEP_BUDGET_MS = 280000;
// A queued plan request is read every PLAN_POLL_MS for up to PLAN_WAIT_MS a
// step, and given up after PLAN_MAX_MS (each takes about 1 to 2 minutes).
const PLAN_POLL_MS = 10000;
const PLAN_WAIT_MS = 240000;
const PLAN_MAX_MS = 20 * 60 * 1000;
const BOT_API = 'https://discord.com/api/v10';
const THREAD_KEY = 'kbf:discord:thread:orders:';

export const Status = { planning: 'planning', drawing: 'drawing', images: 'images', building: 'building', review: 'review', approved: 'approved', submitted: 'submitted', failed: 'failed' };
const WORKING = [Status.planning, Status.drawing, Status.building];

const THEME_SETTINGS = `
  query BookSwitch {
    themes(first: 1, roles: [MAIN]) { nodes { files(filenames: ["config/settings_data.json"]) { nodes {
      body { ... on OnlineStoreThemeFileBodyText { content } }
    } } } }
  }`;
const SWITCH_CACHE_MS = 60000;
let switchCache = { at: 0, on: false };

// The "Make books automatically" checkbox of a theme's settings_data.json
// (which opens with a comment block); off when it can't be read.
export function switchFromSettings(content) {
  try {
    const data = JSON.parse(String(content || '').replace(/^\s*\/\*[\s\S]*?\*\/\s*/, ''));
    const current = typeof data.current === 'string' ? (data.presets || {})[data.current] : data.current;
    return Boolean(current && current.book_automation === true);
  } catch (e) {
    return false;
  }
}

// Whether the published theme has book automation switched on (theme
// settings → Book production), read through the Admin API (read_themes)
// at most once a minute per instance. Off when it can't be read.
export async function automationOn({ query, now = Date.now() } = {}) {
  if (now - switchCache.at < SWITCH_CACHE_MS) return switchCache.on;
  let on = false;
  try {
    const run = query || (await import('../shopify.js')).adminGraphQL;
    const data = await run(THEME_SETTINGS);
    const file = data && data.themes && data.themes.nodes[0] && data.themes.nodes[0].files.nodes[0];
    on = switchFromSettings(file && file.body && file.body.content);
  } catch (e) {
    console.warn('[book] theme switch not read, automation off:', (e && e.message) || e);
  }
  switchCache = { at: now, on };
  return on;
}

export const bookKey = (orderId, itemId) => BOOK_KEY + orderId + ':' + itemId;
export const UNITS = units();

// --- starting -------------------------------------------------------------

// lines: { lineItemId: quantity } of the books made here, fulfilled with the
// tracking; express: the buyer paid for express delivery.
function orderRecord(payload, itemIds, lines) {
  const a = payload.shipping_address || {};
  return {
    orderId: String(payload.id),
    number: String(payload.name || payload.id).replace(/^#/, '').toUpperCase(),
    email: payload.email || payload.contact_email || '',
    phone: payload.phone || '',
    customerId: payload.customer && payload.customer.id ? String(payload.customer.id) : '',
    shipping: {
      name: a.name || '', firstName: a.first_name || '', lastName: a.last_name || '', company: a.company || '',
      address1: a.address1 || '', address2: a.address2 || '', city: a.city || '', provinceCode: a.province_code || '',
      zip: a.zip || '', countryCode: a.country_code || '', phone: a.phone || ''
    },
    items: itemIds,
    lines,
    express: (payload.shipping_lines || []).some((l) => /express/i.test(String(l.title || '') + ' ' + String(l.code || '')))
  };
}

// The Shopify line item id of each sheet item (orderSheet lists a line once
// per copy, in the same order).
const lineIdsOf = (payload) => (payload.line_items || []).flatMap((l) => Array(Math.max(1, Number(l.quantity) || 1)).fill(String(l.id || '')));

// Starts a book for every item of a Shopify order payload that has a cover,
// a photo and a binding. Resolves the keys started (an item already started
// is left alone).
export async function startBooks(redis, payload, { details = productDetails, kick = nextStep, post = postToDiscord, progress = showProgress, photos = withPhotos, inProgress = markInProgress } = {}) {
  payload = await photos(payload);
  const products = await details((payload.line_items || []).map((l) => l.product_id));
  const sheet = orderSheet(payload, products);
  const ready = sheet.items.filter((i) => i.assets.front_cover && i.assets.child_photo && bindingOf(i.binding));
  const skipped = sheet.items.filter((i) => !ready.includes(i));
  const orderId = String(payload.id);
  const thread = { key: orderId, name: sheet.order_number };
  if (skipped.length) {
    await post('orders', { content: '⚠️ Not made automatically (no cover, photo or binding): item ' + skipped.map((i) => i.item_id).join(', ') + '.', thread });
  }
  if (!ready.length) return [];
  const lineIds = lineIdsOf(payload);
  const lines = {};
  for (const item of ready) {
    const id = lineIds[sheet.items.indexOf(item)];
    if (id) lines[id] = (lines[id] || 0) + 1;
  }
  await redis.set(ORDER_KEY + orderId, orderRecord(payload, ready.map((i) => i.item_id), lines), { ex: TTL_S });
  const started = [];
  for (const item of ready) {
    const key = bookKey(orderId, item.item_id);
    const book = {
      orderId, number: sheet.order_number, itemId: item.item_id, item, binding: bindingOf(item.binding),
      status: Status.planning, unit: 0, tries: 0, fails: 0, plan: null, art: {}, flags: {}, cost: 0,
      folder: 'books/' + sheet.order_number.toLowerCase() + '-' + randomBytes(8).toString('hex') + '/' + item.item_id + '/',
      startedAt: Date.now(), updatedAt: Date.now(), history: []
    };
    noteStatus(book);
    if (!(await redis.set(key, book, { nx: true, ex: TTL_S }))) continue;
    if (await progress(book)) await redis.set(key, book, { ex: TTL_S });
    await redis.zadd(INDEX_KEY, { score: Date.now(), member: key });
    started.push(key);
  }
  for (const key of started) await kick(key);
  if (started.length) {
    await inProgress(orderId).catch((e) => console.error('[book] order ' + orderId + ' not marked In progress:', (e && e.message) || e));
  }
  return started;
}

// --- the chain -------------------------------------------------------------

function workerUrl() {
  const base = process.env.BOOK_WORKER_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : '');
  return base.replace(/\/+$/, '') + '/api/cron/book';
}

// Asks the worker to run the book's next step.
// With QSTASH_TOKEN the request goes out through Upstash QStash, which calls
// the worker afresh: Vercel stops a chain of a function calling itself after
// a few hops (508 INFINITE_LOOP_DETECTED), so direct calls only suit a local
// worker. QSTASH_URL is the account's region (qstash.upstash.io unless set).
export async function nextStep(key, { fetchImpl = fetch } = {}) {
  const body = JSON.stringify({ key });
  const auth = 'Bearer ' + process.env.CRON_SECRET;
  const token = process.env.QSTASH_TOKEN;
  const res = token
    ? await fetchImpl((process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/+$/, '') + '/v2/publish/' + workerUrl(), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Upstash-Forward-Authorization': auth,
        'Upstash-Failure-Callback': workerUrl(), 'Upstash-Failure-Callback-Forward-Authorization': auth
      },
      body,
      signal: AbortSignal.timeout(15000)
    })
    : await fetchImpl(workerUrl(), {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(15000)
    });
  if (!res.ok) throw new Error('book-kick-' + (token ? 'qstash-' : '') + res.status);
}

const DEFAULT_DEPS = {
  plan: startPlan, edit: startEdit, poll: pollPlan, draw: drawUnit, fix: fixUnit, check: checkPage, cover: printCover, wrap: paintWrap, dims: coverDimensions, put: putObject,
  load: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('book-fetch-' + res.status);
    return Buffer.from(await res.arrayBuffer());
  },
  kick: nextStep, post: postToDiscord, card: postReviewCard, imagesCard: postImagesCard, progress: showProgress, now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms))
};

const FAL_BILLING = 'https://fal.ai/dashboard/billing';
const OPENAI_BILLING = 'https://platform.openai.com/settings/organization/billing/overview';

// Why a step failed, as shown on the #orders card and the review page: an
// out-of-credit refusal names the provider to top up, anything else stays as
// thrown. fal's client reports a refused request as a bare 'Forbidden' (an
// ApiError with status 403, which fal gives a locked, unpaid account).
export function failureText(err) {
  const message = String((err && err.message) || err);
  if (err && err.name === 'ApiError' && (err.status === 402 || err.status === 403)) {
    return 'fal.ai out of credit: top up at ' + FAL_BILLING + ' then Retry';
  }
  if (/openai-\d{3}$/.test(message) && err && /insufficient_quota|billing_hard_limit_reached/.test(String(err.code || ''))) {
    return 'OpenAI out of credit: top up at ' + OPENAI_BILLING + ' then Retry';
  }
  return message.slice(0, 300);
}

// Runs one step of a book; another call already on it makes this a no-op.
export async function runStep(redis, key, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const lock = key + ':lock';
  if (!(await redis.set(lock, 1, { nx: true, px: LOCK_MS }))) return 'busy';
  let book = await redis.get(key);
  if (book && book.status === Status.images && (book.fixes || []).length) {
    try {
      await runFix(redis, key, book, d);
    } finally {
      await redis.del(lock);
    }
    const after = await redis.get(key);
    if (after && after.status === Status.images && (after.fixes || []).length) await d.kick(key);
    return Status.images;
  }
  if (!book || !WORKING.includes(book.status)) {
    await redis.del(lock);
    return 'idle';
  }
  const startedAt = Date.now();
  let again = false;
  let pause = 0;
  try {
    if (!(await goingBack(redis, key, book))) again = await advance(book, d, redis);
    book.fails = 0;
  } catch (err) {
    book.fails = (book.fails || 0) + 1;
    book.error = failureText(err);
    console.error('[book] ' + key + ' ' + book.status + ' failed (' + book.fails + '/' + MAX_FAILS + '):', (err && err.stack) || err);
    if (book.fails >= MAX_FAILS || /not-configured|invalid/.test(book.error)) {
      book.resume = book.status;
      book.status = Status.failed;
      await d.card(redis, book, { failed: true }).catch((e) => console.error('[book] failure card not posted:', (e && e.message) || e));
    } else {
      again = true;
      pause = Math.min(RETRY_MS * book.fails, Math.max(0, STEP_BUDGET_MS - (Date.now() - startedAt)));
    }
  }
  if (await goingBack(redis, key, book)) {
    await redis.del(backKey(key));
    book.status = Status.images;
    again = false;
    pause = 0;
  }
  book.updatedAt = d.now();
  noteStatus(book, book.updatedAt);
  await d.progress(book);
  await redis.set(key, book, { ex: TTL_S });
  if (WORKING.includes(book.status)) await redis.zadd(INDEX_KEY, { score: book.updatedAt, member: key });
  else await redis.zrem(INDEX_KEY, key);
  await redis.del(lock);
  if (pause) await d.sleep(pause);
  if (again) await d.kick(key);
  return book.status;
}

// Stops a book whose step died on every delivery, with a Retry card; a redraw
// is dropped with an error on its page. Resolves 'busy' while a step (or a
// dead one's lock) is on the book.
export async function stopBook(redis, key, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const lock = key + ':lock';
  if (!(await redis.set(lock, 1, { nx: true, px: LOCK_MS }))) return 'busy';
  try {
    let book = await redis.get(key);
    const error = 'The step stopped without an answer on every try';
    if (book && book.status === Status.images && (book.fixes || []).length) {
      ({ book } = await mutateBook(redis, key, (b) => {
        b.fixErrors = b.fixErrors || {};
        for (const f of b.fixes || []) b.fixErrors[f.unit] = error;
        b.fixes = [];
      }));
    } else if (book && WORKING.includes(book.status)) {
      Object.assign(book, { resume: book.status, status: Status.failed, error, updatedAt: d.now() });
      noteStatus(book, book.updatedAt);
      await d.card(redis, book, { failed: true }).catch((e) => console.error('[book] failure card not posted:', (e && e.message) || e));
      await redis.set(key, book, { ex: TTL_S });
    } else {
      return 'idle';
    }
    await redis.zrem(INDEX_KEY, key);
    await d.progress(book);
    return 'stopped';
  } finally {
    await redis.del(lock);
  }
}

// Whether the reviewer asked to leave this book's PDF build.
async function goingBack(redis, key, book) {
  return (book.status === Status.building || book.status === Status.review) && Boolean(await redis.get(backKey(key)));
}

// What the page checker compares a unit's picture with.
const checkContext = (book, shown) => ({
  language: book.item.language || 'English', childName: book.item.child_name, heroLook: book.plan.hero_look,
  scene: shown.scene, cast: shown.cast, companions: book.plan.companions.map((c) => c.name)
});

// Reads the book's queued plan request until it is done or this step's time
// is up (null). A lost or stuck request is dropped, so a retry queues anew.
async function waitForPlan(book, d) {
  if (d.now() - book.planJob.at > PLAN_MAX_MS) {
    book.planJob = null;
    throw new Error('plan-openai-slow: no plan after ' + PLAN_MAX_MS / 60000 + ' min');
  }
  const until = Date.now() + PLAN_WAIT_MS;
  for (;;) {
    let done;
    try {
      done = await d.poll(book.planJob);
    } catch (err) {
      if (/-404$/.test(String(err && err.message))) book.planJob = null;
      throw err;
    }
    if (done) return done;
    if (Date.now() + PLAN_POLL_MS > until) return null;
    await d.sleep(PLAN_POLL_MS);
  }
}

// One step; true when another follows at once.
async function advance(book, d, redis) {
  if (book.status === Status.planning) {
    // The draft, then the editor's pass over it: each queued at OpenAI in one
    // step and read in the next ones until it is done.
    if (!book.planJob) {
      book.planJob = { ...(book.plan ? await d.edit(book.item, book.plan) : await d.plan(book.item)), at: d.now() };
      return true;
    }
    const done = await waitForPlan(book, d);
    if (!done) return true;
    const kind = book.planJob.kind;
    book.planJob = null;
    book.cost = (book.cost || 0) + (Number(done.cost) || 0);
    if (done.error) throw new Error(done.error);
    book.plan = done.plan;
    if (kind === 'draft') return true;
    book.status = Status.drawing;
    book.unit = 0;
    return true;
  }
  if (book.status === Status.drawing) {
    const unit = UNITS[book.unit];
    const shown = planOf(book.plan, unit.id);
    const prev = unit.kind === 'back' ? '' : book.unit > 0 ? book.art[UNITS[book.unit - 1].id] : '';
    const { jpeg, cost } = await d.draw(book.item, book.plan, unit, shown, { previousUrl: prev ? publicUrl(prev) : '' });
    book.cost = (book.cost || 0) + (Number(cost) || 0);
    const check = await d.check(jpeg, shown.text, checkContext(book, shown));
    book.cost += Number(check.cost) || 0;
    if (!check.ok && book.tries < MAX_REDRAWS) {
      book.tries++;
      book.flags[unit.id] = check.problems;
      // A rejected drawing is paid for and thrown away; kept so the cost can be explained.
      const spent = (Number(cost) || 0) + (Number(check.cost) || 0);
      book.rejects = [...(book.rejects || []), { unit: unit.id, problems: check.problems, cost: spent, at: d.now() }];
      console.warn('[book] ' + book.number + ' ' + book.itemId + ' ' + unit.id + ' rejected by the page check (' + money(spent) + '): ' + check.problems);
      return true;
    }
    if (check.ok) delete book.flags[unit.id];
    else book.flags[unit.id] = check.problems;
    const key = book.folder + unit.id + '.jpg';
    await d.put(key, jpeg, 'image/jpeg');
    addVersion(book, unit.id, { key, source: 'drawn', ok: check.ok, problems: check.ok ? '' : check.problems, cost: Number(cost) || 0, at: d.now() });
    book.art[unit.id] = key;
    book.tries = 0;
    book.unit++;
    if (book.unit < UNITS.length) return true;
    book.status = Status.images;
    await d.imagesCard(redis, book);
    return false;
  }
  if (book.status === Status.building) {
    // Upscaled to print resolution a batch at a time, each image paid for once.
    const up = d.upscale === undefined ? (upscaleConfigured() ? upscaleImage : null) : d.upscale;
    if (up) {
      book.hires = book.hires || {};
      const todo = UNITS.filter((u) => !book.hires[u.id]).slice(0, UPSCALE_BATCH);
      if (todo.length) {
        await Promise.all(todo.map(async (u) => {
          const factor = (book.upscale || {})[u.id];
          const big = await up(publicUrl(book.art[u.id]), factor ? { factor } : undefined);
          book.cost = (book.cost || 0) + big.cost;
          const key = book.folder + 'hires/' + u.id + '.jpg';
          await d.put(key, big.jpeg, 'image/jpeg');
          book.hires[u.id] = key;
        }));
        return true;
      }
    }
    // The print cover: the preview's fold removed, then upscaled; paid for once.
    if (!book.frontReady) {
      if (!book.frontKey) {
        const cover = await d.cover(await d.load(book.item.assets.front_cover));
        book.cost = (book.cost || 0) + cover.cost;
        book.foldPx = cover.foldPx;
        book.frontKey = book.folder + 'front.jpg';
        await d.put(book.frontKey, cover.jpeg, 'image/jpeg');
      }
      if (up) {
        const big = await up(publicUrl(book.frontKey));
        book.cost = (book.cost || 0) + big.cost;
        book.frontKey = book.folder + 'hires/front.jpg';
        await d.put(book.frontKey, big.jpeg, 'image/jpeg');
      }
      book.frontReady = true;
      return true;
    }
    const layout = coverLayout(await d.dims(book.binding));
    // Print sizes in mm, for the review page's resolution figures.
    book.coverMm = { width: layout.width, height: layout.height, front: coverFaces(layout).front.width };
    const hires = book.hires || {};
    // The cover wrap (spine, hinges, bleed, turn-in) painted around both
    // covers as one picture, then upscaled; paid for once.
    if (!book.wrapKey && d.wrap) {
      const faces = coverFaces(layout);
      const [back, cover] = await Promise.all([d.load(publicUrl(hires.back || book.art.back)), d.load(publicUrl(book.frontKey))]);
      const note = book.wrapNote || '';
      const painted = await d.wrap(back, cover, { width: layout.width, height: layout.height, backFace: faces.back, frontFace: faces.front }, note ? { note } : undefined);
      let cost = Number(painted.cost) || 0;
      // Each painting keeps its own key, so earlier wraps stay as versions.
      const id = randomBytes(6).toString('hex');
      let key = book.folder + 'versions/wrap-' + id + '.jpg';
      await d.put(key, painted.image, 'image/jpeg');
      const base = key;
      if (up) {
        const { width } = await sharp(painted.image).metadata();
        const big = await up(publicUrl(key), { factor: upscaleFactor(width, px(layout.width, 300)) });
        cost += Number(big.cost) || 0;
        key = book.folder + 'hires/wrap-' + id + '.jpg';
        await d.put(key, big.jpeg, 'image/jpeg');
      }
      book.cost = (book.cost || 0) + cost;
      addVersion(book, 'wrap', { key, base, source: note ? 'fix' : 'drawn', note, by: book.wrapNoteBy || '', ok: true, cost, at: d.now() });
      book.wrapKey = key;
      delete book.wrapNote;
      delete book.wrapNoteBy;
      return true;
    }
    // A wrap the reviewer asked to bring up to print resolution.
    if (book.wrapUpscale && up) {
      const { base, factor } = book.wrapUpscale;
      const big = await up(publicUrl(base), { factor });
      const cost = Number(big.cost) || 0;
      const key = book.folder + 'hires/wrap-' + randomBytes(6).toString('hex') + '.jpg';
      await d.put(key, big.jpeg, 'image/jpeg');
      book.cost = (book.cost || 0) + cost;
      addVersion(book, 'wrap', { key, base, source: 'upscale', note: '×' + factor, by: book.wrapUpscale.by || '', ok: true, cost, at: d.now() });
      book.wrapKey = key;
      delete book.wrapUpscale;
      return true;
    }
    const art = {};
    await Promise.all(UNITS.map(async (u) => { art[u.id] = await d.load(publicUrl(hires[u.id] || book.art[u.id])); }));
    const front = await d.load(publicUrl(book.frontKey));
    const wrap = book.wrapKey ? await d.load(publicUrl(book.wrapKey)) : null;
    const { pdf, pages, dpi } = await bookPdf({ front, art, layout, trim: trimOf(productUid(book.binding)), title: book.plan.title, wrap });
    const sheet = await contactSheet(front, art);
    book.pdfKey = book.folder + pdfName(book);
    book.sheetKey = book.folder + 'pages.jpg';
    await d.put(book.pdfKey, pdf, 'application/pdf');
    await d.put(book.sheetKey, sheet, 'image/jpeg');
    book.pdfPages = pages;
    book.dpi = dpi;
    book.pdfBytes = pdf.length;
    book.status = Status.review;
    await d.card(redis, book, {});
    return false;
  }
  return false;
}

// BTK-[order]-[item]-[child]-[binding]-Complete.pdf, the production rules'
// file name, in URL-safe ASCII.
export function pdfName(book) {
  const slug = (t) => String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const binding = book.binding ? book.binding[0].toUpperCase() + book.binding.slice(1) : '';
  return ['BTK', slug(book.number.replace(/^BTK-/i, '')), book.itemId, slug(book.item.child_name) || 'Child', binding, 'Complete'].filter(Boolean).join('-') + '.pdf';
}

// --- Discord ----------------------------------------------------------------

const money = (n) => '$' + (Number(n) || 0).toFixed(2);

// The review card's resolution line: the lowest effective DPI, and which
// artworks are under MIN_DPI.
export function dpiLine(dpi) {
  const all = Object.entries(dpi || {});
  if (!all.length) return '⚠️ Resolution: not measured.';
  const label = (id) => (id === 'front' ? 'front cover' : unitLabel(UNITS.find((u) => u.id === id)));
  const low = all.filter(([, n]) => n < MIN_DPI);
  const min = Math.min(...all.map(([, n]) => n));
  if (!low.length) return '✅ Resolution: every page and the cover at least ' + MIN_DPI + ' dpi (lowest ' + min + ').';
  const which = low.length === all.length ? 'everything (cover and all pages)' : low.map(([id, n]) => label(id) + ' ' + n).join(', ');
  return '⚠️ Resolution: under ' + MIN_DPI + ' dpi, will print soft: ' + which + '. Lowest ' + min + ' dpi.';
}

export function reviewMessage(book, { failed = false } = {}) {
  const item = book.item;
  const head = (item.child_name || 'Book') + ' · ' + item.product_title + ' · ' + (book.binding || item.binding);
  if (failed) {
    return {
      content: '❌ **Book ' + book.itemId + ' stopped** while ' + (book.resume || 'working') + ': `' + String(book.error || '').slice(0, 300) + '`\n' + head,
      components: [{ type: 1, components: [{ type: 2, style: 2, label: 'Retry', custom_id: 'btk:bookretry:' + book.orderId + ':' + book.itemId }] }]
    };
  }
  const flags = Object.entries(book.flags || {});
  const lines = [
    '📕 **Book ' + book.itemId + ' is ready for review**: ' + head,
    'PDF (' + (book.pdfPages || '?') + ' pages, ' + Math.round((book.pdfBytes || 0) / 1e6) + ' MB): ' + bookUrl(book.pdfKey),
    'Cost: ' + money(book.cost) + rejectsNote(book),
    book.foldPx
      ? 'Cover: the preview\'s book-edge effect was removed (left ' + book.foldPx + ' px redrawn); the rest is the approved cover. Check its left edge: ' + bookUrl(book.frontKey)
      : '⚠️ Cover: no preview book-edge effect found, so the cover is used as it is. Check its left edge.',
    flags.length
      ? '⚠️ Still failing the page check after ' + MAX_REDRAWS + ' redraws, do not approve before checking: ' + flags.map(([id, p]) => unitLabel(UNITS.find((u) => u.id === id)) + ' (' + p + ')').join('; ')
      : '✅ Every page passed the check (wording, family rule, anatomy, no mockup effects).',
    dpiLine(book.dpi),
    'Format: Gelato 35-page photo-book file (cover wrap, endpapers, 32 pages). PDF/X-4 not verified.',
    'Approve sends it to Gelato (with the order\'s other approved books).'
  ];
  return {
    content: lines.join('\n').slice(0, 2000),
    embeds: [{ image: { url: bookUrl(book.sheetKey) } }],
    components: [{ type: 1, components: [
      { type: 2, style: 3, label: 'Approve and send to Gelato', custom_id: 'btk:bookok:' + book.orderId + ':' + book.itemId },
      { type: 2, style: 5, label: 'Open PDF', url: bookUrl(book.pdfKey) },
      { type: 2, style: 5, label: 'Review page', url: reviewUrl(book) }
    ] }]
  };
}

// What the drawings the page check rejected cost, and on which pages:
// " · 3 drawings rejected by the page check ($0.29): pages 4–5 ×2, page 32".
export function rejectsNote(book) {
  const rejects = book.rejects || [];
  if (!rejects.length) return '';
  const counts = new Map();
  for (const r of rejects) counts.set(r.unit, (counts.get(r.unit) || 0) + 1);
  const spent = rejects.reduce((sum, r) => sum + (Number(r.cost) || 0), 0);
  const pages = [...counts].map(([id, n]) => unitLabel(UNITS.find((u) => u.id === id)) + (n > 1 ? ' ×' + n : ''));
  return ' · ' + rejects.length + ' drawing' + (rejects.length > 1 ? 's' : '') + ' rejected by the page check (' + money(spent) + '): ' + pages.join(', ');
}

// The card that stops a book for the team to check its pages.
export function imagesMessage(book) {
  const item = book.item || {};
  const flags = Object.keys(book.flags || {});
  const label = (id) => unitLabel(UNITS.find((u) => u.id === id));
  return {
    content: [
      '🖼️ **Book ' + book.itemId + ': pages drawn, check them before the PDF** · ' + [item.child_name, item.product_title, book.binding].filter(Boolean).join(' · '),
      flags.length ? '⚠️ Failing the automatic check: ' + flags.map(label).join(', ') + '.' : '✅ Every page passed the automatic check.',
      'Cost so far: ' + money(book.cost) + rejectsNote(book),
      'On the review page: redraw a page with a note, replace it with your own image, pick an earlier version, then **Approve pages** to build the PDF.'
    ].join('\n').slice(0, 2000),
    components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Review the pages', url: reviewUrl(book) }] }]
  };
}

export async function postImagesCard(redis, book, { post = postToDiscord } = {}) {
  return postInOrder(redis, book.orderId, book.number, imagesMessage(book), { post, fallback: 'The review page link is in the book\'s status message.' });
}

// Posts the review (or failure) card into the order's #orders post. Buttons
// need the bot to post it; without the bot the card goes out by webhook,
// without buttons.
export async function postReviewCard(redis, book, options = {}, { post = postToDiscord } = {}) {
  return postInOrder(redis, book.orderId, book.number, reviewMessage(book, options), { post });
}

// Posts msg (with buttons) into an order's #orders post as the bot; without
// the bot it goes out by webhook, without buttons. Resolves true when the
// buttons were posted.
export async function postInOrder(redis, orderId, number, msg, { post = postToDiscord, fallback = 'Give the bot access to #orders.' } = {}) {
  const threadId = String((await redis.get(THREAD_KEY + orderId)) || '');
  const token = process.env.DISCORD_BOT_TOKEN;
  if (threadId && token) {
    const res = await fetch(BOT_API + '/channels/' + threadId + '/messages', {
      method: 'POST',
      headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...msg, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) return true;
    console.warn('[book] bot could not post in the order post (' + res.status + '): ' + (await res.text()).slice(0, 200));
  }
  const note = '\n(No buttons: the bot could not post here. ' + fallback + ')';
  await post('orders', { content: (msg.content + note).slice(0, 2000), embeds: msg.embeds, thread: { key: orderId, name: number } });
  return false;
}

// --- starting by hand ----------------------------------------------------------

// The note in a new order's #orders post while automatic production is off,
// with a button that starts its books (lib/btk-bot.js bookstart).
export function startOfferMessage(payload) {
  const number = orderNumber(payload);
  return {
    content: '📕 Automatic book production is off, so this order\'s books are not being made. Press **Make the book** to start them.',
    components: [{ type: 1, components: [{ type: 2, style: 1, label: 'Make the book', custom_id: 'btk:bookstart:' + number }] }]
  };
}

export async function offerStart(redis, payload, deps = {}) {
  return postInOrder(redis, String(payload.id), orderNumber(payload), startOfferMessage(payload), { ...deps, fallback: 'Start it with /btk book ' + orderNumber(payload) + '.' });
}

// Starts an order's books on an admin's request, whatever the automation
// switch says, and says so in the order's post when nothing new started
// (already made or in progress, or no cover, photo or binding).
export async function startOrder(redis, payload, by, { start = startBooks, post = postToDiscord } = {}) {
  const started = await start(redis, payload);
  if (!started.length) {
    await post('orders', { content: 'ℹ️ ' + by + ' asked to make the book, but nothing new started: its books are already made or in progress, or no item has a cover, photo and binding.', thread: { key: String(payload.id), name: orderNumber(payload) } });
  }
  return started;
}

// --- progress ----------------------------------------------------------------

// Each status a book reaches, with when ({ status, at } in book.history): the
// source for order-status emails.
export function noteStatus(book, at = Date.now()) {
  book.history = book.history || [];
  const last = book.history[book.history.length - 1];
  if (!last || last.status !== book.status) book.history.push({ status: book.status, at });
}

const STEP = {
  planning: '✍️ Writing the story',
  drawing: '🎨 Drawing the pages',
  images: '🖼️ Pages to check',
  building: '📄 Building the print PDF',
  review: '👀 Waiting for approval',
  approved: '✅ Approved',
  submitted: '📦 Sent to Gelato',
  failed: '❌ Stopped'
};

const when = (ms) => '<t:' + Math.floor(ms / 1000) + ':t>';

// The book's live status line in its order's #orders post.
export function progressMessage(book) {
  const item = book.item || {};
  let now = STEP[book.status] || book.status;
  if (book.status === Status.drawing) {
    const unit = UNITS[Math.min(book.unit, UNITS.length - 1)];
    now += ': ' + unitLabel(unit) + ' (' + (book.unit + 1) + ' of ' + UNITS.length + ')' + (book.tries ? ', redraw ' + book.tries + ' after the page check' : '');
  }
  if (book.status === Status.images) now += (book.fixes || []).length ? ': ' + book.fixes.length + ' redraw(s) running' : ': open the review page';
  if (book.status === Status.review) now += ': use the card below';
  if (book.status === Status.approved) now += ' by ' + (book.approvedBy || '?') + ', waiting for the order\'s other books';
  if (book.status === Status.submitted) now += ' as ' + (book.gelatoOrderType === 'draft' ? 'a draft' : 'an order') + ' `' + (book.gelatoOrderId || '?') + '`';
  if (book.status === Status.failed) now += ' while ' + (book.resume || 'working') + ': `' + String(book.error || '').slice(0, 200) + '` (Retry on the card below)';
  const lines = [
    '📖 **Book ' + book.itemId + '** · ' + [item.child_name, item.product_title, book.binding].filter(Boolean).join(' · '),
    '**Now:** ' + now,
    'Cost so far: ' + money(book.cost) + (Object.keys(book.flags || {}).length ? ' · ⚠️ ' + Object.keys(book.flags).length + ' page(s) flagged' : ''),
    (book.history || []).map((h) => (STEP[h.status] || h.status).split(' ')[0] + ' ' + when(h.at)).join(' → '),
    [Status.images, Status.building, Status.review].includes(book.status) ? 'Review page: ' + reviewUrl(book) : null
  ].filter((l) => l !== null);
  return { content: lines.join('\n').slice(0, 2000) };
}

// Posts the book's status message into its order's #orders post, or edits it
// once posted (book.progress), and retags the post. Resolves true when
// book.progress was set now; never throws.
export async function showProgress(book, { post = postToDiscord, edit = editDiscordMessage, retag = retagOrder } = {}) {
  try {
    const msg = progressMessage(book);
    await retag(book.orderId, { book });
    if (book.progress && book.progress.id) {
      await edit('orders', book.progress.id, msg, { threadId: book.progress.thread });
      return false;
    }
    const sent = await post('orders', { ...msg, thread: { key: book.orderId, name: book.number } }, { wait: true });
    if (!sent || !sent.id) return false;
    book.progress = { id: String(sent.id), thread: String(sent.channel_id || '') };
    return true;
  } catch (err) {
    console.warn('[book] status message not updated:', (err && err.message) || err);
    return false;
  }
}

// --- page review ---------------------------------------------------------------

const EDIT_LOCK_MS = 15000;
export const MAX_NOTE = 1000;

// A unit's artwork versions, oldest first ({ key, source: drawn | fix |
// upload, note, by, ok, problems, cost, at, printReady }). Books drawn before
// versions were kept get their current artwork as the only version.
export function versionsOf(book, unitId) {
  const list = (book.versions || {})[unitId];
  if (list && list.length) return list;
  const key = unitId === 'wrap' ? book.wrapKey : (book.art || {})[unitId];
  return key ? [{ key, source: 'drawn', ok: !(book.flags || {})[unitId], problems: (book.flags || {})[unitId] || '', at: 0 }] : [];
}

export function addVersion(book, unitId, version) {
  book.versions = book.versions || {};
  book.versions[unitId] = versionsOf(book, unitId).slice();
  book.versions[unitId].push(version);
}

// Width in px a unit's artwork needs for 300 dpi print; an image this wide
// goes into the PDF without upscaling.
export const printWidth = (unit) => px(PAGE_MM, 300) * (unit.kind === 'spread' ? 2 : 1);

// Makes one of a unit's versions its artwork: the page flag follows that
// version's check, and its print copy (for the back cover also the cover
// wrap) is made again at the next build. False when there is no such version.
export function useVersion(book, unitId, key) {
  const v = versionsOf(book, unitId).find((x) => x.key === key);
  if (!v) return false;
  book.art[unitId] = key;
  book.flags = book.flags || {};
  if (v.ok) delete book.flags[unitId];
  else book.flags[unitId] = v.problems || 'not checked';
  book.hires = book.hires || {};
  if (v.printReady) book.hires[unitId] = key;
  else delete book.hires[unitId];
  if (unitId === 'back') delete book.wrapKey;
  if (book.dpi) delete book.dpi[unitId];
  return true;
}

// Read-modify-write of a book under a short edit lock, shared by the review
// page and the redraw worker (the step lock is held through a whole redraw).
// fn may throw to refuse; resolves { book, out }.
export async function mutateBook(redis, key, fn, { tries = 40, wait = 250 } = {}) {
  const lock = key + ':edit';
  for (let i = 0; !(await redis.set(lock, 1, { nx: true, px: EDIT_LOCK_MS })); i++) {
    if (i >= tries) throw new Error('book-busy');
    await new Promise((r) => setTimeout(r, wait));
  }
  try {
    const book = await redis.get(key);
    if (!book) throw new Error('book-gone');
    const out = await fn(book);
    book.updatedAt = Date.now();
    noteStatus(book, book.updatedAt);
    await redis.set(key, book, { ex: TTL_S });
    return { book, out };
  } finally {
    await redis.del(lock);
  }
}

// extra: fields the review page reads, such as ask (a choice to offer).
function refuse(text, extra = {}) {
  const err = Object.assign(new Error(text), extra);
  err.refused = true;
  throw err;
}

const unitOf = (id) => UNITS.find((u) => u.id === id);

// Pages change while they wait to be checked, or while the PDF waits for
// approval, which sends the book back to the page check.
function openForEdit(b) {
  if (b.status === Status.review) b.status = Status.images;
  if (b.status !== Status.images) refuse('The pages can only be changed while they wait to be checked or approved.');
}

// Queues a redraw of a unit with the reviewer's note; the worker runs it.
export async function queueFix(redis, key, unitId, note, by, { kick = nextStep } = {}) {
  const text = String(note || '').trim();
  if (!unitOf(unitId)) refuse('Unknown page.');
  if (!text || text.length > MAX_NOTE) refuse('Write what to change (up to ' + MAX_NOTE + ' characters).');
  const { book } = await mutateBook(redis, key, (b) => {
    openForEdit(b);
    b.fixes = b.fixes || [];
    if (b.fixes.some((f) => f.unit === unitId)) refuse('That page is already being redrawn.');
    b.fixes.push({ id: randomBytes(6).toString('hex'), unit: unitId, note: text, by: String(by || ''), at: Date.now() });
    if (b.fixErrors) delete b.fixErrors[unitId];
  });
  await redis.zadd(INDEX_KEY, { score: book.updatedAt, member: key });
  try {
    await kick(key);
  } catch (err) {
    console.error('[book] redraw of ' + key + ' ' + unitId + ' not started:', (err && err.message) || err);
    await mutateBook(redis, key, (b) => { b.fixes = (b.fixes || []).filter((f) => f.unit !== unitId); });
    refuse('The redraw could not start. Try again in a minute.');
  }
  return book;
}

// Runs the first queued redraw (the step lock is held by runStep).
async function runFix(redis, key, book, d) {
  const job = book.fixes[0];
  const unit = unitOf(job.unit);
  let made = null;
  let error = '';
  let checkCost = 0;
  try {
    if (job.upscale) {
      const up = d.upscale === undefined ? (upscaleConfigured() ? upscaleImage : null) : d.upscale;
      if (!up) throw new Error('Upscaling is not set up (FAL_KEY).');
      const { jpeg, cost } = await up(publicUrl(book.art[unit.id]), { factor: job.upscale });
      const vkey = book.folder + 'versions/' + unit.id + '-' + job.id + '.jpg';
      await d.put(vkey, jpeg, 'image/jpeg');
      // Same picture, larger: it keeps the check of the image it came from.
      const from = versionsOf(book, unit.id).find((v) => v.key === book.art[unit.id]) || {};
      made = { key: vkey, source: 'upscale', note: '×' + job.upscale, by: job.by, ok: from.ok !== false, problems: from.problems || '', cost: Number(cost) || 0, at: d.now(), printReady: true };
    } else {
      const shown = planOf(book.plan, unit.id);
      const { jpeg, cost } = await d.fix(book.item, book.plan, unit, shown, publicUrl(book.art[unit.id]), job.note);
      const check = await d.check(jpeg, shown.text, checkContext(book, shown));
      const vkey = book.folder + 'versions/' + unit.id + '-' + job.id + '.jpg';
      await d.put(vkey, jpeg, 'image/jpeg');
      made = { key: vkey, source: 'fix', note: job.note, by: job.by, ok: check.ok, problems: check.ok ? '' : check.problems, cost: Number(cost) || 0, at: d.now() };
      checkCost = Number(check.cost) || 0;
    }
  } catch (err) {
    error = failureText(err);
    console.error('[book] redraw of ' + key + ' ' + job.unit + ' failed:', (err && err.stack) || err);
  }
  const { book: saved } = await mutateBook(redis, key, (b) => {
    b.fixes = (b.fixes || []).filter((f) => f.id !== job.id);
    b.fixErrors = b.fixErrors || {};
    if (made) {
      b.cost = (b.cost || 0) + made.cost + checkCost;
      addVersion(b, unit.id, made);
      useVersion(b, unit.id, made.key);
      delete b.fixErrors[unit.id];
    } else {
      b.fixErrors[unit.id] = error;
    }
  });
  if ((saved.fixes || []).length) await redis.zadd(INDEX_KEY, { score: saved.updatedAt, member: key });
  else await redis.zrem(INDEX_KEY, key);
  await d.progress(saved);
}

// A reviewer's own image for a unit: turned upright, cut to the unit's shape,
// checked like a drawn page and made the unit's artwork.
export async function replaceUnit(redis, key, unitId, buffer, by, { check = checkPage, put = putObject } = {}) {
  const unit = unitOf(unitId);
  if (!unit) refuse('Unknown page.');
  let jpeg;
  try {
    const upright = await sharp(buffer, { failOn: 'error' }).rotate().jpeg({ quality: 95 }).toBuffer();
    jpeg = await cutToUnit(upright, unit);
  } catch (e) {
    refuse('That file is not an image we can read (use JPEG, PNG or WebP).');
  }
  const { width, height } = await sharp(jpeg).metadata();
  if (width < 512) refuse('That image is too small (' + width + ' px wide).');
  const before = await redis.get(key);
  if (!before || (before.status !== Status.images && before.status !== Status.review)) refuse('The pages can only be changed while they wait to be checked or approved.');
  const shown = planOf(before.plan, unit.id);
  const result = await check(jpeg, shown.text, checkContext(before, shown));
  const vkey = before.folder + 'versions/' + unit.id + '-up-' + randomBytes(6).toString('hex') + '.jpg';
  await put(vkey, jpeg, 'image/jpeg');
  const version = { key: vkey, source: 'upload', by: String(by || ''), ok: result.ok, problems: result.ok ? '' : result.problems, cost: 0, at: Date.now(), width, height, printReady: width >= printWidth(unit) };
  const { book } = await mutateBook(redis, key, (b) => {
    openForEdit(b);
    b.cost = (b.cost || 0) + (Number(result.cost) || 0);
    addVersion(b, unit.id, version);
    useVersion(b, unit.id, vkey);
  });
  return book;
}

// Makes an earlier (or later) version a unit's artwork again.
export async function pickVersion(redis, key, unitId, versionKey) {
  const { book } = await mutateBook(redis, key, (b) => {
    openForEdit(b);
    if ((b.fixes || []).some((f) => f.unit === unitId)) refuse('That page is being redrawn; wait for it to finish.');
    if (!useVersion(b, unitId, String(versionKey || ''))) refuse('That version is gone.');
  });
  return book;
}

// Removes an uploaded version that is not in use, from the book and from R2.
export async function deleteUpload(redis, key, unitId, versionKey, { del = deleteObject } = {}) {
  const vkey = String(versionKey || '');
  let gone = null;
  await mutateBook(redis, key, (b) => {
    if (b.status !== Status.images && b.status !== Status.review) refuse('This book can no longer be changed.');
    const list = versionsOf(b, unitId);
    const v = list.find((x) => x.key === vkey);
    if (!v) refuse('That version is gone.');
    if (v.source !== 'upload') refuse('Only your own uploads can be deleted.');
    const current = unitId === 'wrap' ? b.wrapKey : (b.art || {})[unitId];
    if (vkey === current || (b.hires || {})[unitId] === vkey) refuse('That image is in use; use another version first.');
    b.versions = b.versions || {};
    b.versions[unitId] = list.filter((x) => x !== v);
    gone = v;
  });
  // A failed delete only leaves an unused file behind.
  await Promise.all([...new Set([gone.key, gone.base].filter(Boolean))].map((k) => del(k).catch(() => {})));
}

// The pages are checked: build the PDF.
export async function approvePages(redis, key, by, { kick = nextStep, progress = showProgress } = {}) {
  const { book } = await mutateBook(redis, key, (b) => {
    if (b.status !== Status.images) refuse('These pages are ' + b.status + ', not waiting to be checked.');
    if ((b.fixes || []).length) refuse('Wait for the redraws to finish first.');
    b.status = Status.building;
    b.pagesApprovedBy = String(by || '');
  });
  await redis.del(backKey(key));
  await redis.zadd(INDEX_KEY, { score: book.updatedAt, member: key });
  await progress(book);
  await kick(key);
  return book;
}

// --- the cover wrap ------------------------------------------------------------

// The wrap changes while the PDF waits for approval; the PDF is then built
// again, reusing the pages and the front cover.
function rebuildForWrap(b) {
  if (b.status !== Status.review) refuse('The cover wrap can be changed once the PDF is built and waits for approval.');
  b.status = Status.building;
}

async function startRebuild(redis, key, book, undo, { kick, progress }) {
  await redis.zadd(INDEX_KEY, { score: book.updatedAt, member: key });
  try {
    await kick(key);
  } catch (err) {
    console.error('[book] wrap change of ' + key + ' not started:', (err && err.message) || err);
    await mutateBook(redis, key, undo);
    refuse('The change could not start. Try again in a minute.');
  }
  await progress(book);
}

// Paints the wrap again with the reviewer's note, then rebuilds the PDF.
export async function queueWrapFix(redis, key, note, by, { kick = nextStep, progress = showProgress } = {}) {
  const text = String(note || '').trim();
  if (!text || text.length > MAX_NOTE) refuse('Write what to change (up to ' + MAX_NOTE + ' characters).');
  let before = '';
  const { book } = await mutateBook(redis, key, (b) => {
    rebuildForWrap(b);
    b.versions = b.versions || {};
    b.versions.wrap = versionsOf(b, 'wrap').slice();
    before = b.wrapKey || '';
    b.wrapNote = text;
    b.wrapNoteBy = String(by || '');
    delete b.wrapKey;
  });
  await startRebuild(redis, key, book, (b) => { b.status = Status.review; if (before) b.wrapKey = before; delete b.wrapNote; delete b.wrapNoteBy; }, { kick, progress });
  return book;
}

// A reviewer's own wrap, cut to the current wrap's size, then the PDF rebuilt.
export async function replaceWrap(redis, key, buffer, by, { load = DEFAULT_DEPS.load, put = putObject, kick = nextStep, progress = showProgress } = {}) {
  const before = await redis.get(key);
  if (!before || before.status !== Status.review || !before.wrapKey) refuse('The cover wrap can be changed once the PDF is built and waits for approval.');
  const { width, height } = await sharp(await load(publicUrl(before.wrapKey))).metadata();
  let jpeg;
  try {
    jpeg = await sharp(buffer, { failOn: 'error' }).rotate().resize(width, height, { fit: 'cover', position: 'centre' }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  } catch (e) {
    refuse('That file is not an image we can read (use JPEG, PNG or WebP).');
  }
  const vkey = before.folder + 'versions/wrap-up-' + randomBytes(6).toString('hex') + '.jpg';
  await put(vkey, jpeg, 'image/jpeg');
  let was = '';
  const { book } = await mutateBook(redis, key, (b) => {
    rebuildForWrap(b);
    was = b.wrapKey;
    addVersion(b, 'wrap', { key: vkey, base: vkey, source: 'upload', by: String(by || ''), ok: true, cost: 0, at: Date.now() });
    b.wrapKey = vkey;
  });
  await startRebuild(redis, key, book, (b) => { b.status = Status.review; b.wrapKey = was; }, { kick, progress });
  return book;
}

// Makes an earlier wrap the one printed, then rebuilds the PDF.
export async function pickWrap(redis, key, versionKey, { kick = nextStep, progress = showProgress } = {}) {
  let was = '';
  const { book } = await mutateBook(redis, key, (b) => {
    const v = versionsOf(b, 'wrap').find((x) => x.key === String(versionKey || ''));
    if (!v) refuse('That version is gone.');
    rebuildForWrap(b);
    was = b.wrapKey;
    b.wrapKey = v.key;
  });
  await startRebuild(redis, key, book, (b) => { b.status = Status.review; b.wrapKey = was; }, { kick, progress });
  return book;
}

// --- upscaling on request ------------------------------------------------------

// The upscale that takes an image of this width just past the target width
// (a 300 dpi print), between 1.2x and 4x.
export const upscaleFactor = (width, target) => Math.min(4, Math.max(1.2, Math.ceil(((target * 1.02) / width) * 10) / 10));

// The painted (not yet upscaled) wrap behind a printed one; wraps from before
// versions kept it sit at fixed keys.
function wrapBase(book) {
  const v = versionsOf(book, 'wrap').find((x) => x.key === book.wrapKey);
  if (v && v.base) return v.base;
  const m = /^(.*)hires\/wrap(-[0-9a-f]+)?\.jpg$/.exec(book.wrapKey || '');
  return m ? m[1] + (m[2] ? 'versions/wrap' + m[2] : 'wrap') + '.jpg' : book.wrapKey;
}

// Brings one image up to 300 dpi with a larger upscale. Before the PDF is
// built a page is upscaled at once into a new version; after, the book
// rebuilds its PDF with it.
export async function queueUpscale(redis, key, unitId, by, { load = DEFAULT_DEPS.load, dims = coverDimensions, kick = nextStep, progress = showProgress, configured = upscaleConfigured() } = {}) {
  if (!configured) refuse('Upscaling is not set up (FAL_KEY).');
  const book = await redis.get(key);
  if (!book) refuse('That book is no longer stored.');
  const wrap = unitId === 'wrap';
  const unit = wrap ? null : unitOf(unitId);
  if (!wrap && !unit) refuse('Unknown page.');
  if (wrap ? book.status !== Status.review : book.status !== Status.images && book.status !== Status.review) refuse('Images can be upscaled while they wait to be checked or approved.');
  const source = wrap ? wrapBase(book) : book.art[unitId];
  const target = wrap ? px(coverLayout(await dims(book.binding)).width, 300) : printWidth(unit);
  const { width } = await sharp(await load(publicUrl(source))).metadata();
  if (width >= target) refuse('This image is already wide enough for 300 dpi (' + width + ' px).');
  const factor = upscaleFactor(width, target);
  if (!wrap && book.status === Status.images) return queueUpscaleNow(redis, key, unitId, factor, by, kick);
  const built = book.status === Status.review;
  let prev = {};
  const { book: saved } = await mutateBook(redis, key, (b) => {
    if (b.status !== book.status) refuse('The book changed meanwhile; try again.');
    if (wrap) b.wrapUpscale = { base: source, factor, by: String(by || '') };
    else {
      prev = { hires: (b.hires || {})[unitId], dpi: (b.dpi || {})[unitId], upscale: (b.upscale || {})[unitId] };
      b.upscale = { ...(b.upscale || {}), [unitId]: factor };
      if (b.hires) delete b.hires[unitId];
      if (b.dpi) delete b.dpi[unitId];
    }
    if (built) b.status = Status.building;
  });
  if (built) {
    await startRebuild(redis, key, saved, (b) => {
      b.status = Status.review;
      delete b.wrapUpscale;
      if (wrap) return;
      if (prev.hires) b.hires[unitId] = prev.hires;
      if (prev.dpi) b.dpi = { ...(b.dpi || {}), [unitId]: prev.dpi };
      if (prev.upscale) b.upscale[unitId] = prev.upscale;
      else delete b.upscale[unitId];
    }, { kick, progress });
  }
  return { factor, built };
}

// Runs a page's upscale now, like a redraw, so the upscaled image becomes a
// version to see and use; the build then takes it as it is.
async function queueUpscaleNow(redis, key, unitId, factor, by, kick) {
  const id = randomBytes(6).toString('hex');
  const { book } = await mutateBook(redis, key, (b) => {
    if (b.status !== Status.images) refuse('The book changed meanwhile; try again.');
    b.fixes = b.fixes || [];
    if (b.fixes.some((f) => f.unit === unitId)) refuse('That page is already being redrawn or upscaled.');
    b.fixes.push({ id, unit: unitId, upscale: factor, note: '', by: String(by || ''), at: Date.now() });
    if (b.fixErrors) delete b.fixErrors[unitId];
  });
  await redis.zadd(INDEX_KEY, { score: book.updatedAt, member: key });
  try {
    await kick(key);
  } catch (err) {
    console.error('[book] upscale of ' + key + ' ' + unitId + ' not started:', (err && err.message) || err);
    await mutateBook(redis, key, (b) => { b.fixes = (b.fixes || []).filter((f) => f.id !== id); });
    refuse('The upscale could not start. Try again in a minute.');
  }
  return { factor, built: false };
}

// Back to the pages from the PDF build, the built PDF, an approval or a
// book sent to Gelato. While the PDF is built the request waits for the
// step on it: the work already paid for (upscaled pages, cover, wrap) stays
// for the next build. gelato is the reviewer's choice for a sent book:
// 'delete' its draft or 'keep' the Gelato order as it is.
export async function reopenPages(redis, key, { gelato = '', progress = showProgress, kick = nextStep, get = getOrder, remove = deleteDraft } = {}) {
  const now = await redis.get(key);
  if (now && now.status === Status.building) {
    await redis.set(backKey(key), 1, { ex: TTL_S });
    await kick(key);
    return now;
  }
  if (now && now.status === Status.submitted) return reopenSent(redis, key, now, { gelato, progress, get, remove });
  const { book } = await mutateBook(redis, key, (b) => {
    if (b.status !== Status.review && b.status !== Status.approved) refuse('This book is ' + b.status + ' and cannot go back to its pages.');
    b.status = Status.images;
  });
  await progress(book);
  return book;
}

// A sent book back to its pages. The live Gelato order decides what to ask:
// a draft may be deleted or kept; a paid order is never changed, so the
// edited book goes out later as a new order. Deleting a draft returns the
// order's other books in it to approved, so they go out again together.
async function reopenSent(redis, key, sent, { gelato, progress, get, remove }) {
  const id = sent.gelatoOrderId || '';
  let live = null;
  try {
    live = id ? await get(id) : null;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  const draft = Boolean(live) && live.orderType === 'draft';
  if (live && gelato !== 'delete' && gelato !== 'keep') {
    refuse('Choose what happens to the Gelato order.', {
      ask: draft
        ? { kind: 'draft', text: 'This book is in Gelato draft ' + id + '. Delete that draft, or keep it? Approving the book again sends a new draft either way.' }
        : { kind: 'paid', text: 'Gelato order ' + id + ' is already a paid order (' + (live.fulfillmentStatus || 'status unknown') + ') and cannot be changed. If you edit this book, approving it again sends a new Gelato draft for it: a reprint that is paid again when you submit it. The first order stays as it is.' }
    });
  }
  if (gelato === 'delete') {
    if (!draft) refuse('Gelato order ' + id + ' is no longer a draft, so it cannot be deleted from here.');
    await remove(id);
    await redis.del(GELATO_KEY + id);
    await redis.zrem(UNTRACKED_KEY, id);
    const order = await redis.get(ORDER_KEY + sent.orderId);
    for (const itemId of (order && order.items) || []) {
      const other = bookKey(sent.orderId, itemId);
      if (other === key) continue;
      const { book: b, out: moved } = await mutateBook(redis, other, (x) => {
        if (x.status !== Status.submitted || x.gelatoOrderId !== id) return false;
        x.status = Status.approved;
        delete x.gelatoOrderId;
        delete x.gelatoOrderType;
        return true;
      });
      if (moved) await progress(b);
    }
  }
  const { book } = await mutateBook(redis, key, (b) => {
    if (b.status !== Status.submitted || (b.gelatoOrderId || '') !== id) refuse('This book changed meanwhile; reload the page.');
    if (live && gelato === 'keep') b.earlierOrders = [...(b.earlierOrders || []), id];
    b.status = Status.images;
    delete b.gelatoOrderId;
    delete b.gelatoOrderType;
  });
  await progress(book);
  return book;
}

// --- approval ----------------------------------------------------------------

// An admin approved a book: once every book of the order is approved they go
// to Gelato as one order. Resolves the text to show.
export async function approveBook(redis, orderId, itemId, by, { create = createOrder, progress = showProgress } = {}) {
  const key = bookKey(orderId, itemId);
  const book = await redis.get(key);
  if (!book) return 'That book is no longer stored.';
  if (book.status === Status.submitted) return 'Already sent to Gelato (' + (book.gelatoOrderId || '?') + ').';
  if (book.status !== Status.review && book.status !== Status.approved) return 'Book ' + itemId + ' is ' + book.status + ', not ready to approve.';
  book.status = Status.approved;
  book.approvedBy = by;
  noteStatus(book);
  await progress(book);
  await redis.set(key, book, { ex: TTL_S });

  const order = await redis.get(ORDER_KEY + orderId);
  if (!order) return 'Approved, but the order\'s address is no longer stored; send it from the Gelato dashboard.';
  const books = await Promise.all(order.items.map((id) => redis.get(bookKey(orderId, id))));
  // Books already in a kept Gelato order stay there; the rest go out together.
  const pending = (b) => !b || (b.status !== Status.approved && b.status !== Status.submitted);
  if (books.some(pending)) return 'Approved by ' + by + '. Waiting for book ' + order.items.filter((id, i) => pending(books[i])).join(', ') + ' before sending to Gelato.';
  const ready = books.filter((b) => b.status === Status.approved);

  const lock = ORDER_KEY + orderId + ':submit';
  if (!(await redis.set(lock, 1, { nx: true, px: 60000 }))) return 'Approved; the order is being sent to Gelato.';
  try {
    const made = await create(order, ready.map((b) => ({ itemId: b.itemId, binding: b.binding, pdfUrl: bookUrl(b.pdfKey) })));
    await redis.set(GELATO_KEY + made.id, orderId, { ex: TTL_S });
    await redis.zadd(UNTRACKED_KEY, { score: Date.now(), member: made.id });
    for (const b of ready) {
      b.status = Status.submitted;
      b.gelatoOrderId = made.id;
      b.gelatoOrderType = made.orderType;
      noteStatus(b);
      await progress(b);
      await redis.set(bookKey(orderId, b.itemId), b, { ex: TTL_S });
    }
    const shipping = order.express ? (made.shipmentMethodUid ? ', express (' + made.shipmentMethodUid + ')' : ', **standard: Gelato quoted no express method**') : '';
    const earlier = [...new Set(ready.flatMap((b) => b.earlierOrders || []))];
    return 'Approved by ' + by + ' and sent to Gelato as ' + (made.orderType === 'draft' ? 'a **draft** (submit it in the Gelato dashboard)' : 'an order') + shipping + ': `' + made.id + '`.' + (earlier.length ? ' A new order: the earlier one (`' + earlier.join('`, `') + '`) stays as it is.' : '');
  } catch (err) {
    await redis.del(lock);
    return 'Approved, but Gelato refused the order: `' + String((err && err.message) || err).slice(0, 300) + '`. Press Approve again once fixed.';
  }
}

// --- tracking ----------------------------------------------------------------

// Copies a Gelato order's tracking to its Shopify order once it has shipped
// (fulfilling the books' lines, which emails the customer), and says so in
// the order's post. Resolves 'tracked', 'waiting' (not shipped yet) or 'unknown'
// (not an order sent from here, or already tracked).
export async function syncTracking(redis, gelatoId, { get = getOrder, fulfil = addTracking, post = postToDiscord } = {}) {
  const orderId = await redis.get(GELATO_KEY + gelatoId);
  const since = orderId ? await redis.zscore(UNTRACKED_KEY, gelatoId) : null;
  if (since === null) return 'unknown';
  const tracking = trackingOf(await get(gelatoId));
  if (!tracking) return 'waiting';
  // Gelato sends several webhooks at once (one per book and status): only the
  // call that takes the order off the list goes on; a failure puts it back.
  if (!(await redis.zrem(UNTRACKED_KEY, gelatoId))) return 'unknown';
  const order = await redis.get(ORDER_KEY + orderId);
  let fulfilled;
  try {
    fulfilled = await fulfil(String(orderId), (order && order.lines) || {}, tracking);
  } catch (e) {
    await redis.zadd(UNTRACKED_KEY, { score: since, member: gelatoId });
    throw e;
  }
  const number = order ? order.number : String(orderId);
  const text = fulfilled
    ? '📦 Tracking added to the Shopify order (the customer is emailed): ' + tracking.company + ' ' + tracking.numbers.join(', ') + '.'
    : '📦 Gelato\'s tracking ' + tracking.numbers.join(', ') + ' was not added: nothing left to fulfil in Shopify.';
  await post('orders', { content: text, thread: { key: String(orderId), name: number } }).catch(() => {});
  return 'tracked';
}

// Asks Gelato which orders still without tracking have shipped, all in one
// request, and copies the tracking of those; the Gelato webhook usually gets
// there first. Resolves how many got their tracking.
export async function syncUntracked(redis, { now = Date.now(), statuses = orderStatuses, ...deps } = {}) {
  await redis.zremrangebyscore(UNTRACKED_KEY, 0, now - UNTRACKED_MS);
  const ids = (await redis.zrange(UNTRACKED_KEY, 0, -1)).map(String);
  if (!ids.length) return 0;
  const status = await statuses(ids);
  let tracked = 0;
  for (const id of ids.filter((i) => SHIPPED.has(status[i]))) {
    try {
      if ((await syncTracking(redis, id, deps)) === 'tracked') tracked++;
    } catch (e) {
      console.error('[book] tracking of Gelato order ' + id + ' not synced:', (e && e.message) || e);
    }
  }
  return tracked;
}

// Restarts a stopped book where it stopped.
export async function retryBook(redis, orderId, itemId, { kick = nextStep, progress = showProgress } = {}) {
  const key = bookKey(orderId, itemId);
  const book = await redis.get(key);
  if (!book) return 'That book is no longer stored.';
  if (book.status !== Status.failed) return 'Book ' + itemId + ' is ' + book.status + '.';
  book.status = book.resume || Status.planning;
  book.fails = 0;
  book.error = '';
  noteStatus(book);
  await progress(book);
  await redis.set(key, book, { ex: TTL_S });
  await kick(key);
  return 'Restarted book ' + itemId + ' at ' + book.status + '.';
}

// Restarts every working book whose chain has been quiet for STALL_MS.
export async function resumeStalled(redis, { kick = nextStep, now = Date.now() } = {}) {
  const keys = await redis.zrange(INDEX_KEY, 0, now - STALL_MS, { byScore: true });
  let resumed = 0;
  for (const key of keys) {
    const book = await redis.get(key);
    if (!book) {
      await redis.zrem(INDEX_KEY, key);
      continue;
    }
    if (WORKING.includes(book.status) || (book.status === Status.images && (book.fixes || []).length)) {
      await kick(key);
      resumed++;
    } else {
      await redis.zrem(INDEX_KEY, key);
    }
  }
  return resumed;
}
