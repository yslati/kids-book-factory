// /review/<order>/<item>?t=<token>: the team's page for checking a book's
// pages before its PDF is built (lib/book/job.js, status "images"), served by
// the cron function (api/cron/[job].js, job "review") because the Hobby plan
// allows 12 functions. The signed link (lib/book/review-link.js) is the
// access: it only appears in the order's post in #orders.
//
//   GET                      the page
//   GET  &state=1            { status, updatedAt } for the page's refresh
//   GET  &download=<unit>    the unit's current artwork as a file
//   POST (JSON) { t, action: fix | use | approve-pages | reopen | approve, unit, note, version }
//   POST (application/octet-stream) ?t&unit=<unit>   replaces the unit with the body

import { getRedis } from '../redis.js';
import { rawBody } from '../raw-body.js';
import { bookUrl, publicUrl } from '../r2.js';
import { planOf } from './plan.js';
import { unitLabel } from './spec.js';
import { verifyReviewToken } from './review-link.js';
import {
  MAX_NOTE, MAX_REDRAWS, Status, UNITS, approveBook, approvePages, bookKey, dpiLine, pickVersion, queueFix, reopenPages, replaceUnit, versionsOf
} from './job.js';

// Vercel refuses request bodies over 4.5 MB; the page shrinks images to fit.
export const MAX_UPLOAD = 4400000;
const BY = 'review page';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (n) => '$' + (Number(n) || 0).toFixed(2);

function send(res, status, body, type) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (type) {
    res.setHeader('Content-Type', type);
    return res.status(status).send(body);
  }
  return res.status(status).json(body);
}

const page = (title, inner) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>' + esc(title) + '</title><style>' + CSS + '</style></head><body>' + inner + '</body></html>';

const SOURCE = { drawn: 'drawn', fix: 'redrawn', upload: 'your image' };

function versionHtml(v, current, unitId, editable) {
  const label = (SOURCE[v.source] || v.source) + (v.note ? ': “' + v.note + '”' : '');
  const check = v.ok ? '✅' : '⚠️ ' + (v.problems || 'not checked');
  return '<figure class="ver' + (current ? ' ver--on' : '') + '"><a href="' + esc(bookUrl(v.key)) + '" target="_blank" rel="noopener"><img loading="lazy" src="' + esc(bookUrl(v.key)) + '" alt=""></a>' +
    '<figcaption><span title="' + esc(label) + '">' + esc(label.length > 60 ? label.slice(0, 57) + '…' : label) + '</span><small>' + esc(check) + '</small>' +
    (current ? '<b>in use</b>' : editable ? '<button data-act="use" data-unit="' + esc(unitId) + '" data-version="' + esc(v.key) + '">Use this</button>' : '') +
    '</figcaption></figure>';
}

function unitHtml(book, unit, editable) {
  const shown = book.plan ? planOf(book.plan, unit.id) : { text: '' };
  const current = (book.art || {})[unit.id];
  const versions = versionsOf(book, unit.id);
  const flag = (book.flags || {})[unit.id];
  const fixing = (book.fixes || []).find((f) => f.unit === unit.id);
  const error = (book.fixErrors || {})[unit.id];
  const id = esc(unit.id);
  if (!current) return '<section class="unit unit--' + unit.kind + '"><h2>' + esc(unitLabel(unit)) + '</h2><p class="muted">Not drawn yet.</p></section>';
  return '<section class="unit unit--' + unit.kind + '" id="u-' + id + '"><header><h2>' + esc(unitLabel(unit)) + '</h2>' +
    (flag ? '<span class="bad">⚠️ ' + esc(flag) + '</span>' : '<span class="good">✅ passed the check</span>') + '</header>' +
    '<a class="main" href="' + esc(bookUrl(current)) + '" target="_blank" rel="noopener"><img src="' + esc(bookUrl(current)) + '" alt="' + esc(unitLabel(unit)) + '"></a>' +
    (shown.text ? '<blockquote>' + esc(shown.text) + '</blockquote>' : '<p class="muted">No words on this ' + (unit.kind === 'back' ? 'cover' : 'page') + '.</p>') +
    (fixing ? '<p class="busy">⏳ Redrawing: “' + esc(fixing.note) + '” (1–2 minutes)</p>' : '') +
    (error ? '<p class="bad">❌ The last redraw failed: ' + esc(error) + '. Try again.</p>' : '') +
    '<div class="tools"><a class="btn" href="?t=' + esc(book.token) + '&download=' + id + '">Download</a>' +
    (editable && !fixing
      ? '<label class="btn">Replace…<input type="file" accept="image/jpeg,image/png,image/webp" data-unit="' + id + '" hidden></label>' +
        '<form data-act="fix" data-unit="' + id + '"><textarea name="note" maxlength="' + MAX_NOTE + '" rows="2" placeholder="What to change, e.g. make her smile, remove the second dog"></textarea><button>Redraw with this fix</button></form>'
      : '') + '</div>' +
    (versions.length > 1 ? '<details><summary>' + versions.length + ' versions</summary><div class="vers">' + versions.map((v) => versionHtml(v, v.key === current, unit.id, editable && !fixing)).join('') + '</div></details>' : '') +
    '</section>';
}

export function renderReview(book, token) {
  book = { ...book, token };
  const item = book.item || {};
  const head = [item.child_name, item.product_title, book.binding].filter(Boolean).join(' · ');
  const editable = book.status === Status.images;
  const fixes = (book.fixes || []).length;
  const flags = Object.keys(book.flags || {}).length;
  let bar = '';
  if (book.status === Status.planning || book.status === Status.drawing) bar = '<p class="busy">⏳ Still drawing (' + Object.keys(book.art || {}).length + ' of ' + UNITS.length + '). This page refreshes by itself.</p>';
  if (editable) {
    bar = '<p>Check every page: the words, the child, hands and faces. Redraw a page with a note, replace it with your own image (it is cut to the page\'s shape), or go back to an earlier version. Then build the PDF.</p>' +
      (flags ? '<p class="bad">⚠️ ' + flags + ' page(s) still fail the automatic check (after ' + MAX_REDRAWS + ' automatic redraws).</p>' : '') +
      '<button class="primary" data-act="approve-pages"' + (fixes ? ' disabled' : '') + '>' + (fixes ? 'Wait for ' + fixes + ' redraw(s)' : 'Approve pages and build the PDF') + '</button>';
  }
  if (book.status === Status.building) bar = '<p class="busy">⏳ Building the print PDF (upscaling, cover wrap). This page refreshes by itself.</p>';
  if (book.status === Status.review) {
    bar = '<p>The PDF is ready (' + esc(book.pdfPages || '?') + ' pages). Check the cover wrap and spine, then send it.</p><p>' + esc(dpiLine(book.dpi)) + '</p>' +
      '<p><a class="btn" href="' + esc(bookUrl(book.pdfKey)) + '" target="_blank" rel="noopener">Open the PDF</a> <a class="btn" href="' + esc(bookUrl(book.frontKey)) + '" target="_blank" rel="noopener">Front cover</a>' +
      (book.wrapKey ? ' <a class="btn" href="' + esc(bookUrl(book.wrapKey)) + '" target="_blank" rel="noopener">Cover wrap</a>' : '') + '</p>' +
      '<p><button class="primary" data-act="approve">Approve and send to Gelato</button> <button data-act="reopen">Change pages</button></p>' +
      (book.sheetKey ? '<img class="sheet" src="' + esc(bookUrl(book.sheetKey)) + '" alt="All pages">' : '');
  }
  if (book.status === Status.approved) bar = '<p class="good">✅ Approved by ' + esc(book.approvedBy || '?') + ', waiting for the order\'s other books before going to Gelato.</p>';
  if (book.status === Status.submitted) bar = '<p class="good">📦 Sent to Gelato as ' + (book.gelatoOrderType === 'draft' ? 'a draft' : 'an order') + ' <code>' + esc(book.gelatoOrderId || '?') + '</code>.</p>';
  if (book.status === Status.failed) bar = '<p class="bad">❌ Stopped while ' + esc(book.resume || 'working') + ': ' + esc(book.error || '') + '. Retry from the card in #orders.</p>';
  const showUnits = [Status.drawing, Status.images, Status.building, Status.review, Status.failed].includes(book.status);
  return page('Book ' + book.itemId + ' · ' + book.number, '<main data-status="' + esc(book.status) + '" data-updated="' + esc(book.updatedAt || 0) + '" data-token="' + esc(token) + '">' +
    '<h1>' + esc(book.number) + ' · book ' + esc(book.itemId) + '</h1><p class="head">' + esc(head) + ' · ' + esc(book.plan && book.plan.title ? '“' + book.plan.title + '”' : '') + ' · art ' + money(book.cost) + '</p>' +
    '<div class="bar">' + bar + '<p id="msg" role="status"></p></div>' +
    (showUnits ? '<div class="units">' + UNITS.map((u) => unitHtml(book, u, editable)).join('') + '</div>' : '') +
    '</main><script>' + SCRIPT + '</script>');
}

const CSS = `
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,sans-serif;color:#1d1d1f;background:#f5f4f1}
main{max-width:1500px;margin:0 auto;padding:20px}h1{margin:0;font-size:22px}.head{margin:4px 0 12px;color:#555}
.bar{position:sticky;top:0;z-index:2;background:#fff;border:1px solid #ddd;border-radius:10px;padding:10px 14px;margin-bottom:16px}.bar p{margin:6px 0}
.units{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px}.unit{background:#fff;border:1px solid #ddd;border-radius:10px;padding:10px}
.unit--spread{grid-column:span 2}@media(max-width:700px){.unit--spread{grid-column:auto}}
.unit header{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.unit h2{font-size:16px;margin:0}
.main img{display:block;width:100%;height:auto;border-radius:6px;margin:8px 0;background:#eee}
blockquote{margin:6px 0;padding:6px 10px;background:#f7f6f2;border-left:3px solid #c9b98f;white-space:pre-wrap;font-size:14px}
.tools{display:flex;flex-wrap:wrap;gap:6px;align-items:flex-start}.tools form{display:flex;gap:6px;flex:1 1 100%}
textarea{flex:1;font:inherit;padding:6px;border:1px solid #bbb;border-radius:6px;resize:vertical}
button,.btn{font:inherit;padding:6px 12px;border:1px solid #888;border-radius:6px;background:#fff;color:#1d1d1f;cursor:pointer;text-decoration:none;display:inline-block}
button:disabled{opacity:.5;cursor:default}.primary{background:#1d1d1f;color:#fff;border-color:#1d1d1f;font-weight:600}
.good{color:#1a7f37}.bad{color:#b42318}.busy{color:#8a5a00}.muted{color:#777}
details{margin-top:8px}.vers{display:flex;gap:8px;overflow-x:auto;padding:6px 0}.ver{margin:0;width:170px;flex:0 0 auto;border:2px solid transparent;border-radius:6px;padding:4px}
.ver--on{border-color:#1a7f37}.ver img{width:100%;height:auto;display:block;border-radius:4px}.ver figcaption{font-size:12px;display:flex;flex-direction:column;gap:3px}
.sheet{max-width:100%;border-radius:6px;margin-top:8px}#msg:empty{display:none}
`;

const SCRIPT = `
(() => {
  const main = document.querySelector('main');
  const token = main.dataset.token;
  const msg = document.getElementById('msg');
  const say = (t, bad) => { msg.textContent = t; msg.className = bad ? 'bad' : 'busy'; };
  async function act(body) {
    say('Working…');
    const res = await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: token, ...body }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return say(out.error || 'Failed (' + res.status + ')', true);
    location.reload();
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'approve' && !confirm('Send this book to Gelato?')) return;
    b.disabled = true;
    act({ action: b.dataset.act, unit: b.dataset.unit, version: b.dataset.version });
  });
  document.addEventListener('submit', (e) => {
    const f = e.target.closest('form[data-act="fix"]');
    if (!f) return;
    e.preventDefault();
    const note = f.note.value.trim();
    if (!note) return say('Write what to change first.', true);
    f.querySelector('button').disabled = true;
    act({ action: 'fix', unit: f.dataset.unit, note });
  });
  // Shrinks a picked image under the upload limit (re-encoded as JPEG).
  async function fit(file) {
    const LIMIT = ${MAX_UPLOAD};
    if (file.size <= LIMIT && /jpe?g/.test(file.type)) return file;
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
    let scale = Math.min(1, 6000 / Math.max(img.width, img.height));
    for (let q = 0.92; ; q -= 0.07) {
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
      if (blob.size <= LIMIT) return blob;
      if (q < 0.75) { scale *= 0.8; q = 0.99; }
    }
  }
  document.addEventListener('change', async (e) => {
    const input = e.target.closest('input[type=file][data-unit]');
    if (!input || !input.files[0]) return;
    try {
      say('Uploading and checking the image…');
      const body = await fit(input.files[0]);
      const res = await fetch(location.pathname + '?t=' + encodeURIComponent(token) + '&unit=' + encodeURIComponent(input.dataset.unit), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) return say(out.error || 'Upload failed (' + res.status + ')', true);
      location.reload();
    } catch (err) { say('Could not read that image: ' + err.message, true); }
  });
  // Refreshes when the book changes (a redraw lands, the PDF is built), unless something is being typed.
  setInterval(async () => {
    if (document.hidden || [...document.querySelectorAll('textarea')].some((t) => t.value.trim())) return;
    const res = await fetch(location.pathname + '?t=' + encodeURIComponent(token) + '&state=1').catch(() => null);
    const s = res && res.ok ? await res.json() : null;
    if (s && String(s.updatedAt) !== main.dataset.updated) location.reload();
  }, 6000);
})();
`;

const KEY_PART = { order: /^\d{1,20}$/, item: /^\d{2,3}$/ };

export async function handler(req, res, { redis = getRedis() } = {}) {
  const q = req.query || {};
  const orderId = String(q.order || '');
  const itemId = String(q.item || '');
  if (!KEY_PART.order.test(orderId) || !KEY_PART.item.test(itemId)) return send(res, 404, page('Not found', '<main><h1>Not found</h1></main>'), 'text/html; charset=utf-8');
  const isJson = req.method === 'POST' && /json/.test(String(req.headers['content-type'] || ''));
  const body = isJson && req.body && typeof req.body === 'object' ? req.body : {};
  const token = String(body.t || q.t || '');
  if (!verifyReviewToken(orderId, itemId, token)) {
    if (req.method !== 'GET') return send(res, 401, { error: 'This link has expired: open the book again from its post in #orders.' });
    return send(res, 401, page('Link expired', '<main><h1>This review link has expired</h1><p>Open the book again from its post in #orders.</p></main>'), 'text/html; charset=utf-8');
  }
  if (!redis) return send(res, 503, { error: 'storage-not-configured' });
  const key = bookKey(orderId, itemId);

  if (req.method === 'GET') {
    const book = await redis.get(key);
    if (!book) return send(res, 404, page('Not found', '<main><h1>This book is no longer stored</h1></main>'), 'text/html; charset=utf-8');
    if (q.state) return send(res, 200, { status: book.status, updatedAt: book.updatedAt || 0 });
    if (q.download) {
      const art = (book.art || {})[String(q.download)];
      if (!art) return send(res, 404, { error: 'no-such-page' });
      const got = await fetch(publicUrl(art), { signal: AbortSignal.timeout(20000) });
      if (!got.ok) return send(res, 502, { error: 'image-unavailable' });
      res.setHeader('Content-Disposition', 'attachment; filename="' + book.number + '-' + itemId + '-' + String(q.download).replace(/[^a-z0-9]/gi, '') + '.jpg"');
      return send(res, 200, Buffer.from(await got.arrayBuffer()), 'image/jpeg');
    }
    return send(res, 200, renderReview(book, token), 'text/html; charset=utf-8');
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method-not-allowed' });

  try {
    if (!isJson) {
      const buffer = Buffer.isBuffer(req.body) ? req.body : await rawBody(req);
      if (!buffer.length || buffer.length > MAX_UPLOAD) return send(res, 413, { error: 'The image must be under ' + Math.floor(MAX_UPLOAD / 1e6) + ' MB.' });
      await replaceUnit(redis, key, String(q.unit || ''), buffer, BY);
      return send(res, 200, { ok: true });
    }
    const unit = String(body.unit || '');
    switch (body.action) {
      case 'fix': await queueFix(redis, key, unit, body.note, BY); break;
      case 'use': await pickVersion(redis, key, unit, body.version); break;
      case 'approve-pages': await approvePages(redis, key, BY); break;
      case 'reopen': await reopenPages(redis, key); break;
      case 'approve': {
        const text = await approveBook(redis, orderId, itemId, BY);
        const book = await redis.get(key);
        if (!book || (book.status !== Status.approved && book.status !== Status.submitted)) return send(res, 409, { error: text });
        return send(res, 200, { ok: true, text });
      }
      default: return send(res, 400, { error: 'Unknown action.' });
    }
    return send(res, 200, { ok: true });
  } catch (err) {
    if (err && err.refused) return send(res, 409, { error: err.message });
    if (err && err.message === 'book-busy') return send(res, 409, { error: 'The book is busy, try again in a moment.' });
    throw err;
  }
}
