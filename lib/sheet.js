// The requests sheet (SHEET_WEBHOOK_URL): everything the backend sees, one
// tab per kind, so it can be sorted, filtered and counted in Google Sheets.
//   Book previews   each product-page cover (/api/preview), with the preview
//                   page's occasion, extra details and add to cart filled in later
//   Custom stories  each custom story cover (/api/custom-story)
//   Orders          each book in an order          (lib/webhooks/shopify.js, else the pixel)
//   Carts           each add to cart               (api/events.js)
//   Checkouts       each checkout started          (api/events.js)
//   Visits          each new visit and its source  (api/events.js)
//   Searches        each storefront search         (api/events.js)
//   Shares          each share click and shared link opened (api/preview.js, api/share.js)
//   Chats           each storefront chat opened    (api/events.js)
//   Daily           each day's totals              (lib/daily-summary.js)
//   Weekly          each week's totals, every Sunday (lib/daily-summary.js)
//   Blocked         each /btk block and unblock (lib/btk-bot.js)
//   Customer uploads each /btk upload link and each photo sent through it
//                   (lib/customer-upload-handler.js)
//   Logs            each #logs report: failed API requests, warnings and
//                   storefront errors (lib/report.js)
//   Third party     storefront errors in scripts that aren't the theme's (lib/report.js)
//   Bot reports     the reports above when a bot or crawler caused them (lib/report.js)
//   Crawler visits  each page view by a recognised crawler (lib/bot-feed.js)
//   Bot visits      each page view by other automation   (lib/bot-feed.js)
// The sheet's Apps Script (sheet/apps-script.js) writes the rows, adding a tab
// or column for any it hasn't seen yet.
//
// Like #previews, cover rows hold the child's name, age, a link to their
// photo (gone once R2 deletes it) and the prompt, and order rows hold the
// buyer's name and email, so the sheet must stay private to the team.

import {
  COLORS, code, codeBlock, countryName, deviceSummary, envTag, field, finish, postToDiscord, redact, visitorOf
} from './discord.js';
import { OCCASIONS, WORLDS } from './custom-prompt.js';
import { attemptLabel } from './provider-order.js';
import { FIX_REASONS, MAX_FIX_NOTE_CHARS, knownReasons } from './prompt.js';
import { bookFunnels, journeyText } from './event-feed.js';
import { inboxUrl } from './chat-feed.js';
import { ratingLabel } from './preview-feed.js';
import { PREVIEW_PAGE, knownBookTitles, storeOrigin } from './store-links.js';
import { getDeadline } from '@vercel/functions';
import { getRedis } from './redis.js';
import { queueChange } from './sheet-queue.js';

export const TABS = {
  previews: 'Book previews',
  custom: 'Custom stories',
  orders: 'Orders',
  carts: 'Carts',
  checkouts: 'Checkouts',
  visits: 'Visits',
  searches: 'Searches',
  shares: 'Shares',
  chats: 'Chats',
  daily: 'Daily',
  weekly: 'Weekly',
  logs: 'Logs',
  blocked: 'Blocked',
  uploads: 'Customer uploads',
  thirdParty: 'Third party',
  botReports: 'Bot reports',
  botVisits: 'Bot visits',
  crawlerVisits: 'Crawler visits'
};

// Where the preview page's share buttons send a link.
export const SHARE_VIA = ['native', 'whatsapp', 'facebook', 'copy'];

// Apps Script answers in 1-5 s with one writer at a time. A call it drops
// never answers, so waiting longer only delays the queued rows behind it.
// Capped by the time the function has left, since it runs after the response.
const TIMEOUT_MS = 10000;
const DEADLINE_MARGIN_MS = 1000;
// The queue starts no call with less time left than this.
const MIN_CALL_MS = 5000;
// Without Redis, a follow-up can beat the preview's own row to the sheet:
// that row is written after the /preview response, while the page loads.
const RETRY_MS = 5000;
// At most one #logs report per tab this often per instance, so a sheet
// outage doesn't post once for every visit.
const REPORT_EVERY_MS = 10 * 60 * 1000;
const lastReport = new Map();

export function sheetConfigured() {
  return Boolean(process.env.SHEET_WEBHOOK_URL && process.env.SHEET_WEBHOOK_SECRET);
}

function oneLine(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// The parent's extra details about the child (preview page and custom story
// page): one line, capped like the storefront field.
export const DETAILS_MAX = 400;

export function cleanDetails(value) {
  return oneLine(value, DETAILS_MAX);
}

function now() {
  return new Date().toISOString();
}

function ageOf(value) {
  const age = parseInt(value, 10);
  return Number.isFinite(age) ? age : '';
}

// Where the visitor is and what they use.
export function placeOf(v) {
  return {
    Country: /^[A-Z]{2}$/.test(v.country) ? countryName(v.country) : '',
    City: v.city || '',
    Device: deviceSummary(v.userAgent),
    'Visitor ID': v.id || ''
  };
}

// The columns both cover tabs end with. outcome is { coverUrl, bookTitle?,
// attempt?, prompt? } or { error, prompt? }.
function coverEnd(req, request, outcome) {
  const failed = Boolean(outcome.error);
  return {
    'Added to cart': '',
    Photo: request.photoUrl || '',
    Cover: failed ? '' : outcome.coverUrl || '',
    Model: !failed && outcome.attempt ? attemptLabel(outcome.attempt) : '',
    // USD, exact where the provider reports token usage (OpenAI); blank otherwise.
    Cost: !failed && typeof outcome.cost === 'number' ? Math.round(outcome.cost * 10000) / 10000 : '',
    Seconds: request.startedAt ? Math.round((Date.now() - request.startedAt) / 100) / 10 : '',
    Customer: request.customerId ? 'Signed in · ' + request.customerId : 'Guest',
    ...placeOf(visitorOf(req)),
    Error: failed ? redact(String(outcome.error)).slice(0, 300) : '',
    Generation: request.generationId || '',
    Prompt: outcome.prompt || ''
  };
}

// "Name is wrong + Hair is wrong: the J is missing", for the sheet and #previews.
// reasons is one FIX_REASONS id or a list of them; extra the cover review's own notes.
export function problemText(reasons, note, extra = []) {
  const labels = knownReasons(reasons).map((r) => FIX_REASONS[r].label)
    .concat(extra.map((e) => oneLine(e && e.label, 60)).filter(Boolean));
  const label = labels.join(' + ');
  const words = oneLine(note, MAX_FIX_NOTE_CHARS);
  return words ? label + ': ' + words : label;
}

// A Book previews row. request: { book, childName, age, language, photoUrl,
// customerId, generationId, startedAt, fix? }, where fix is { of, reason,
// note } for a free fix, and outcome is coverEnd's plus { shareUrl }.
// Occasion, Extra details and Added to cart are filled in by the preview
// page's follow-ups.
export function previewRow(req, request, outcome) {
  const fix = request.fix;
  const { Prompt, ...end } = coverEnd(req, request, outcome);
  return {
    Date: now(),
    Status: outcome.error ? 'Failed' : 'Ready',
    Book: outcome.bookTitle || request.book || '',
    "Child's name": request.childName || '',
    Age: ageOf(request.age),
    Language: request.language || '',
    Occasion: '',
    'Extra details': '',
    ...(fix ? { 'Fix of': fix.of, 'Reported problem': fix.problem || '' } : {}),
    ...end,
    'Share link': outcome.error ? '' : outcome.shareUrl || '',
    Prompt
  };
}

// A Custom stories row. request is the validated request (lib/custom-story.js)
// plus { photoUrl, customerId, startedAt }.
export function customRow(req, request, outcome) {
  return {
    Date: now(),
    Status: outcome.error ? 'Failed' : 'Ready',
    World: WORLDS[request.world] || request.world || '',
    Hero: request.gender === 'girl' ? 'Girl' : 'Boy',
    "Child's name": request.childName || '',
    Age: ageOf(request.age),
    Language: request.language ? request.language.name : '',
    Occasion: request.occasion || '',
    'Story idea': request.brief || '',
    'Extra details': '',
    'Reference book': request.reference || '',
    ...coverEnd(req, request, outcome)
  };
}

function amount(money) {
  return money ? money.amount : '';
}

function currency(money) {
  return money ? money.currency : '';
}

// The tab and rows a storefront event adds (api/events.js), or null. recorded
// is recordEvent's result (lib/event-stats.js): the visit number and the
// traffic source of the visit, or of the visitor's first visit.
export function storefrontRows(event, recorded, visitor) {
  const place = placeOf(visitor);
  const source = recorded && recorded.source ? recorded.source.label : '';

  if (event.name === 'page_viewed') {
    if (!recorded || !recorded.visit || !recorded.source) return null;
    return {
      tab: TABS.visits,
      rows: [{
        Date: now(),
        Source: recorded.source.label,
        Campaign: recorded.source.campaign || '',
        'Landing page': (PREVIEW_PAGE.test(event.path) ? 'Book preview: ' : '') + storeOrigin() + event.path,
        ...(recorded.source.label === 'shared link' ? { 'Shared by': recorded.sharedBy || '' } : {}),
        'Visit number': event.consented === false ? '' : recorded.visit,
        'Cookie consent': event.consented === false ? 'No' : 'Yes',
        ...place
      }]
    };
  }

  if (event.name === 'search_submitted' && event.search) {
    return {
      tab: TABS.searches,
      rows: [{
        Date: now(),
        Search: event.search.query,
        Results: event.search.results,
        Where: event.search.collection ? event.search.collection + ' collection' : 'Search page',
        Page: event.search.collection ? storeOrigin() + event.path : event.search.from ? storeOrigin() + event.search.from : '',
        Source: source,
        ...place
      }]
    };
  }

  if (event.name === 'product_added_to_cart' && event.product) {
    const p = event.product;
    return {
      tab: TABS.carts,
      rows: [{
        Date: now(),
        Book: p.title,
        Variant: p.variant,
        Quantity: p.quantity,
        Price: amount(p.total || p.price),
        Currency: currency(p.total || p.price),
        Source: source,
        ...place
      }]
    };
  }

  if (event.name === 'checkout_started' && event.checkout) {
    const c = event.checkout;
    return {
      tab: TABS.checkouts,
      rows: [{
        Date: now(),
        Total: amount(c.total),
        Currency: currency(c.total),
        Items: c.items.map((i) => i.title + (i.variant ? ' · ' + i.variant : '') + ' ×' + i.quantity).join('; '),
        'Discount codes': c.discounts.join(', '),
        Source: source,
        ...place
      }]
    };
  }

  if (event.name === 'checkout_completed' && event.checkout) {
    const c = event.checkout;
    const order = {
      'Order total': amount(c.total),
      Currency: currency(c.total),
      'Discount codes': c.discounts.join(', '),
      Customer: c.firstOrder === null ? '' : c.firstOrder ? 'First order' : 'Returning',
      Source: source,
      Journey: recorded && recorded.journey ? journeyText(recorded.journey) : '',
      ...place
    };
    const items = c.items.length ? c.items : [{ title: '', variant: '', quantity: '', price: null }];
    return {
      tab: TABS.orders,
      rows: items.map((i) => ({
        Date: now(),
        Order: c.orderId,
        Book: i.title,
        Cover: i.variant,
        Quantity: i.quantity,
        Price: amount(i.price),
        ...order
      }))
    };
  }

  return null;
}

// A Shares row: fields are { Event, Via?, Opens?, Child, Book, Link?,
// Generation? }, then where the visitor is.
export function shareRow(fields, visitor) {
  return { Date: now(), ...fields, ...placeOf(visitor) };
}

// A Chats row: chat is chatOpened's (lib/chat-feed.js), record the preview
// record of the cover it was opened from, or null.
export function chatRow(chat, visitor, record) {
  return {
    Date: now(),
    Page: storeOrigin() + chat.path,
    Child: record ? [record.childName, record.age].filter(Boolean).join(', ') : '',
    Book: (record && record.bookTitle) || '',
    'Cover rating': chat.rating ? ratingLabel(chat.rating) : '',
    'Reply in Inbox': inboxUrl(chat.conversationId),
    Generation: chat.generationId,
    ...placeOf(visitor)
  };
}

// A Logs row (lib/report.js): fields are { Source, Level, Where, Status?,
// Code, Details, ... }, then where the visitor is.
export function logRow(fields, visitor) {
  return { Date: now(), ...fields, ...placeOf(visitor) };
}

// "key (n), key (n)" for the biggest entries of a { key: count } hash.
function top(hash, label = (key) => key, limit = 10) {
  return Object.entries(hash || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, n]) => label(key) + ' (' + n + ')')
    .join(', ');
}

// A Daily row from readDay (lib/event-stats.js). Day stays text: as a date the
// sheet would show it in its own time zone, a day off for UTC days.
export function dailyRow(stats) {
  const c = (name) => stats.count[name] || 0;
  const revenue = Object.entries(stats.revenue || {});
  return {
    Day: stats.day,
    Visitors: stats.visitors,
    Visits: c('visits'),
    'Visits without cookie consent': c('cookieless_visits'),
    'Page views': c('page_viewed'),
    'Product views': c('product_viewed'),
    'Collection views': c('collection_viewed'),
    Searches: c('search_submitted'),
    'Cart views': c('cart_viewed'),
    'Previews started': c('preview_started'),
    'Previews ready': c('preview_ready'),
    'Previews failed': c('preview_failed'),
    'Added to cart': c('product_added_to_cart'),
    'Checkouts started': c('checkout_started'),
    Orders: c('checkout_completed'),
    'Books sold': Object.entries(stats.books || {}).reduce((n, [key, v]) => (key.startsWith('orders:') ? n + v : n), 0),
    Revenue: revenue.length === 1 ? Math.round(revenue[0][1] * 100) / 100 : revenue.map(([cur, n]) => n + ' ' + cur).join(' + '),
    Currency: revenue.map(([cur]) => cur).join(', '),
    'Top sources': top(stats.sources),
    'Orders by source': top(stats.orderSources),
    'Share clicks': c('share_clicked'),
    'Shared links opened': c('share_opened'),
    'Chat link previews': c('share_unfurled'),
    'Crawler visits': c('crawler_visits'),
    'Bot visits': c('bot_visits'),
    // The 10 most viewed books, plus every other book that was added to a cart or ordered.
    'Top books': bookFunnels(stats.books, knownBookTitles()).filter((r, i) => i < 10 || r.carts || r.orders)
      .map((r) => r.title + ' (' + [r.views + ' views', r.previews + ' previews', r.carts + ' carts', r.orders + ' orders'].join(', ') + ')').join('; '),
    'Top searches': top(stats.searches),
    'Top pages': top(stats.pages),
    'Top countries': top(stats.countries, (cc) => countryName(cc))
  };
}

// A Weekly row from sumDays (lib/event-stats.js): the same totals as a day.
export function weeklyRow(week) {
  const { Day, ...totals } = dailyRow({ ...week, day: '' });
  return { Week: week.from + ' to ' + week.to, ...totals };
}

// The preview page's follow-up (api/preview.js): { action: 'occasion',
// generation_id, occasion } when the parent picks or clears an occasion,
// { action: 'details', generation_id, details } when they leave the extra
// details field, and { action: 'cart', generation_id, occasion?, details?,
// variant } when they add the book to the cart, and { action: 'share',
// generation_id, via } when they press a share button. A cart message only
// sets what it has, so a shared link opened elsewhere can't clear the
// parent's answers. Returns { value: { generationId, fields } } or { error }
// for a 400.
export function previewFollowUp(body) {
  const b = body && typeof body === 'object' ? body : {};
  const generationId = oneLine(b.generation_id, 64);
  const occasion = oneLine(b.occasion, 40);
  const details = cleanDetails(b.details);
  if (!['occasion', 'details', 'cart', 'problem', 'rating', 'share'].includes(b.action)) return { error: 'bad-action' };
  if (!/^[A-Za-z0-9-]{1,64}$/.test(generationId)) return { error: 'bad-generation-id' };
  if (occasion && !OCCASIONS.includes(occasion)) return { error: 'bad-occasion' };
  if (b.action === 'share') {
    if (!SHARE_VIA.includes(b.via)) return { error: 'bad-via' };
    return { value: { generationId, via: b.via, fields: { Shared: b.via } } };
  }

  const fields = {};
  if (b.action === 'occasion' || occasion) fields.Occasion = occasion;
  if (b.action === 'details' || details) fields['Extra details'] = details;
  if (b.action === 'cart') fields['Added to cart'] = oneLine(b.variant, 40) || 'Yes';
  if (b.action === 'problem') {
    if (!Object.prototype.hasOwnProperty.call(FIX_REASONS, b.reason)) return { error: 'bad-reason' };
    fields['Reported problem'] = problemText(b.reason, b.note);
  }
  if (b.action === 'rating') {
    if (![1, 2, 3, 4, 5].includes(b.rating)) return { error: 'bad-rating' };
    fields.Rating = b.rating;
  }
  return { value: { generationId, occasion: fields.Occasion || '', details, variant: fields['Added to cart'] || '', fields } };
}

function timeLeftMs() {
  const deadline = getDeadline();
  return deadline ? deadline.getTime() - Date.now() - DEADLINE_MARGIN_MS : TIMEOUT_MS;
}

function timeoutMs() {
  return Math.max(1000, Math.min(TIMEOUT_MS, timeLeftMs()));
}

// Posts to the sheet's script. Resolves to { ok, error, status }; never throws.
async function callSheet(payload) {
  try {
    const res = await fetch(process.env.SHEET_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: process.env.SHEET_WEBHOOK_SECRET, ...payload }),
      signal: AbortSignal.timeout(timeoutMs())
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json && json.ok === true) return { ok: true };
    return { ok: false, status: res.status, error: (json && json.error) || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function reason(result) {
  return result.status ? 'sheet answered ' + result.status + (result.error ? ' ' + result.error : '') : result.error;
}

// #logs never shows the child's name or photo; the generation id finds the
// request in #previews or #custom-generation. Needed because these changes
// run after the response, where withReporting no longer looks.
async function reportLost(title, why, tab, generationId) {
  console.warn('[sheet] ' + title + ' (' + tab + '):', why);
  const last = lastReport.get(tab) || 0;
  if (Date.now() - last < REPORT_EVERY_MS) return;
  lastReport.set(tab, Date.now());
  await postToDiscord('logs', {
    embeds: [finish({
      color: COLORS.warn,
      author: { name: 'Requests sheet' + envTag() },
      title: '⚠️ ' + title,
      description: codeBlock(redact(why), 600),
      fields: [field('Tab', tab), generationId && field('Generation', code(generationId, 64))],
      timestamp: now()
    })]
  }).catch(() => null);
}

function generationOf(job) {
  return job.rows ? job.rows[0].Generation : job.update.generation;
}

const QUEUE_HOOKS = {
  send: callSheet,
  canSend: () => timeLeftMs() >= MIN_CALL_MS,
  now: () => Date.now(),
  onWait: (result, job, waiting) => reportLost(
    'Requests sheet is behind', reason(result) + ' (' + waiting + ' waiting, will retry)', job.tab, generationOf(job)
  ),
  onDrop: (result, job) => {
    if (result.error === 'not-found') {
      console.info('[sheet] no row for generation', job.update.generation, 'in', job.tab);
      return null;
    }
    const title = job.rows ? 'Rows not added to the requests sheet' : 'Row not updated in the requests sheet';
    return reportLost(title, reason(result), job.tab, generationOf(job));
  }
};

// Appends rows to a tab. With Redis, the rows join the sheet queue
// (lib/sheet-queue.js) and true means they're queued; without it they're
// sent once, true meaning the sheet has them. Never throws and does nothing
// while the sheet is off, so a sheet problem can't fail a paid generation or
// an event.
export async function appendRows(tab, rows) {
  if (!sheetConfigured() || !rows.length) return false;
  const redis = getRedis();
  if (redis && (await queueChange(redis, { tab, rows }, QUEUE_HOOKS))) return true;
  const result = await callSheet({ tab, rows });
  if (result.ok) return true;
  await reportLost('Rows not added to the requests sheet', reason(result), tab, rows[0].Generation);
  return false;
}

// Sets fields on a tab's row for this generation; queued like appendRows,
// after any rows queued before it. A row that never turns up (a preview from
// before the sheet existed) is left alone without a report. Without Redis it
// tries once more if the row isn't there yet.
export async function updateRow(tab, generationId, fields) {
  if (!sheetConfigured()) return false;
  const update = { generation: generationId, set: fields };
  const redis = getRedis();
  if (redis && (await queueChange(redis, { tab, update }, QUEUE_HOOKS))) return true;
  const payload = { tab, update };
  let result = await callSheet(payload);
  if (!result.ok && result.error === 'not-found') {
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    result = await callSheet(payload);
  }
  if (result.ok) return true;
  if (result.error === 'not-found') {
    console.info('[sheet] no row for generation', generationId, 'in', tab);
    return false;
  }
  await reportLost('Row not updated in the requests sheet', reason(result), tab, generationId);
  return false;
}
