// /review/<order>/<item>?t=<token>: the team's page for checking a book's
// pages before its PDF is built (lib/book/job.js, status "images"), served by
// the cron function (api/cron/[job].js, job "review") because the Hobby plan
// allows 12 functions. The signed link (lib/book/review-link.js) is the
// access: it only appears in the order's post in #orders.
//
//   GET                      the page
//   GET  &state=1            { status, updatedAt } for the page's refresh
//   GET  &download=<unit>    the unit's current artwork as a file
//   POST (JSON) { t, action: fix | use | delete | upscale | approve-pages | reopen | approve, unit, note, version }
//   POST (application/octet-stream) ?t&unit=<unit>   replaces the unit with the body

import { getRedis } from '../redis.js';
import { rawBody } from '../raw-body.js';
import { bookUrl, publicUrl } from '../r2.js';
import { planOf } from './plan.js';
import { PAGE_MM, unitLabel } from './spec.js';
import { MIN_DPI } from './pdf.js';
import { UPSCALE_FACTOR, USD_PER_MP, upscaleConfigured } from './upscale.js';
import { verifyReviewToken } from './review-link.js';
import {
  MAX_NOTE, MAX_REDRAWS, Status, UNITS, approveBook, approvePages, backKey, bookKey, deleteUpload, dpiLine, pickVersion, pickWrap, queueFix, queueUpscale, queueWrapFix, reopenPages, replaceUnit, replaceWrap, versionsOf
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

const SOURCE = { drawn: 'Drawn', fix: 'Redrawn', upload: 'Your image', upscale: 'Upscaled' };

const STEPS = [
  [Status.drawing, 'Drawing'],
  [Status.images, 'Check pages'],
  [Status.building, 'Build PDF'],
  [Status.review, 'Approve PDF'],
  [Status.submitted, 'Sent to Gelato']
];

function stepsHtml(status) {
  const order = STEPS.map(([s]) => s);
  let at = order.indexOf(status === Status.planning ? Status.drawing : status === Status.approved ? Status.review : status);
  if (status === Status.failed) at = -1;
  return '<ol class="steps">' + STEPS.map(([s, label], i) => '<li class="' + (i < at ? 'done' : i === at ? 'now' : '') + '">' + esc(label) + '</li>').join('') + '</ol>';
}

// Everything the page's script needs about each unit.
const versionData = (v, i, current) => ({
  n: i + 1, key: v.key, url: bookUrl(v.key), source: SOURCE[v.source] || v.source, note: v.note || '', ok: v.ok !== false, problems: v.problems || '',
  by: v.by || '', at: v.at || 0, cost: Number(v.cost) || 0, current: v.key === current, upload: v.source === 'upload'
});

// dpi per pixel of image width at the unit's print width (25.4 mm an inch).
const perPx = (mm) => (mm ? 25.4 / mm : 0);

function unitData(book, unit) {
  const current = (book.art || {})[unit.id] || '';
  const shown = book.plan ? planOf(book.plan, unit.id) : { text: '' };
  const fixing = (book.fixes || []).find((f) => f.unit === unit.id);
  return {
    id: unit.id,
    label: unitLabel(unit),
    kind: unit.kind,
    key: current,
    img: current ? bookUrl(current) : '',
    text: shown.text || '',
    flag: (book.flags || {})[unit.id] || '',
    fixing: fixing ? fixing.note || 'upscale' : '',
    upscaling: fixing ? fixing.upscale || 0 : 0,
    error: (book.fixErrors || {})[unit.id] || '',
    perPx: perPx(PAGE_MM * (unit.kind === 'spread' ? 2 : 1)),
    pdfDpi: (book.dpi || {})[unit.id] || 0,
    upscaled: Boolean((book.hires || {})[unit.id] && book.hires[unit.id] !== current),
    // An upscale asked for here, done at the next build.
    pending: (book.hires || {})[unit.id] ? 0 : (book.upscale || {})[unit.id] || 0,
    versions: current
      ? versionsOf(book, unit.id).map((v, i) => versionData(v, i, current))
      : []
  };
}

function badge(u) {
  if (u.fixing) return '<span class="badge badge--busy">' + (u.upscaling ? 'Upscaling' : 'Redrawing') + '</span>';
  if (u.cover || u.kind === 'wrap') return '<span class="badge">Print cover</span>';
  if (u.error) return '<span class="badge badge--bad">Redraw failed</span>';
  if (u.flag) return '<span class="badge badge--bad" title="' + esc(u.flag) + '">Check failed</span>';
  return '<span class="badge badge--ok">Passed</span>';
}

function cardHtml(u) {
  if (!u.img) return '<div class="card card--' + u.kind + ' card--empty"><span>' + esc(u.label) + '</span><small>Not drawn yet</small></div>';
  // Page 1 and page 32 sit like an open book: page 1 on the right, page 32 on
  // the left, so every row of facing pairs lines up.
  const side = u.kind === 'cover' || u.id === 'p01' ? ' thumb--right' : u.kind === 'page' ? ' thumb--left' : '';
  return '<button type="button" class="card card--' + u.kind + '" data-open="' + esc(u.id) + '">' +
    '<span class="thumb' + side + (u.fixing ? ' thumb--busy' : '') + '"><img loading="lazy" src="' + esc(u.img) + '" alt=""><span class="tick" aria-hidden="true">✓</span></span>' +
    '<span class="card__foot"><span class="card__label">' + esc(u.label) + '</span><span class="card__dpi" data-dpi>' + (u.pdfDpi ? u.pdfDpi + ' dpi' : '') + '</span>' + badge(u) + '</span></button>';
}

const BACK_BUTTON = '<div class="actions"><button type="button" class="btn" data-act="reopen">Back to Check pages</button></div>';
// The choice offered when a sent book goes back to its pages.
const GELATO_ASK = '<dialog id="gelato-ask" class="ask"><p data-ask-text></p><div class="actions">' +
  '<button type="button" class="btn btn--primary" data-gelato="delete">Delete the draft and go back</button>' +
  '<button type="button" class="btn" data-gelato="keep"></button>' +
  '<button type="button" class="btn" data-ask-cancel>Cancel</button></div></dialog>';

export function renderReview(book, token, { goingBack = false } = {}) {
  const item = book.item || {};
  const editable = book.status === Status.images || book.status === Status.review;
  const data = UNITS.map((u) => unitData(book, u));
  // The front cover is the parent's, shown but not edited here.
  const front = book.frontKey ? [{ id: 'front', label: 'front cover', kind: 'cover', cover: true, img: bookUrl(book.frontKey), text: '', perPx: perPx((book.coverMm || {}).front), pdfDpi: (book.dpi || {}).front || 0, printFile: true, upscaled: /\/hires\//.test(book.frontKey), note: 'The parent\'s cover, upscaled for print. It is not changed here.', versions: [] }] : [];
  // While it is painted again the last wrap stays on show.
  const wrapVersions = versionsOf(book, 'wrap');
  const wrapShown = book.wrapKey || (wrapVersions.length ? wrapVersions[wrapVersions.length - 1].key : '');
  const wrap = wrapShown ? [{
    id: 'wrap', label: 'cover wrap', kind: 'wrap', key: wrapShown, img: bookUrl(wrapShown), text: '', flag: '', error: '',
    fixing: book.status === Status.building && book.wrapNote ? book.wrapNote : '',
    upscaling: book.status === Status.building && book.wrapUpscale ? book.wrapUpscale.factor : 0,
    locked: book.status !== Status.review,
    note: 'Back cover, spine and front cover as printed. It can be changed once the PDF is built; a new back cover paints it again.',
    perPx: perPx((book.coverMm || {}).width), pdfDpi: 0, printFile: true, upscaled: /\/hires\//.test(wrapShown),
    versions: wrapVersions.map((v, i) => versionData(v, i, book.wrapKey))
  }] : [];
  const drawn = data.filter((u) => u.img);
  const flagged = drawn.filter((u) => u.flag).length;
  const fixing = drawn.filter((u) => u.fixing).length;
  const title = (book.plan && book.plan.title) || item.product_title || 'Book';
  const meta = [item.child_name, item.product_title, book.binding && book.binding[0].toUpperCase() + book.binding.slice(1), item.language, 'cost ' + money(book.cost)].filter(Boolean);

  let panel = '';
  if (book.status === Status.planning || book.status === Status.drawing) {
    panel = '<p class="lead busy">Drawing page ' + Math.min(drawn.length + 1, UNITS.length) + ' of ' + UNITS.length + '. This page updates by itself.</p>';
  } else if (book.status === Status.images) {
    panel = '<p class="lead">Check every page: the words, the child\'s face, hands and anything odd. Fix a page with a note, replace it with your own image, or go back to an earlier version.</p>' +
      '<div class="actions"><button type="button" class="btn btn--primary" data-start>Review one by one</button>' +
      '<button type="button" class="btn" data-act="approve-pages"' + (fixing ? ' disabled' : '') + '>' + (fixing ? 'Waiting for ' + fixing + ' redraw' + (fixing > 1 ? 's' : '') : 'Approve pages and build the PDF') + '</button></div>';
  } else if (book.status === Status.building) {
    panel = goingBack
      ? '<p class="lead busy">Going back to Check pages once the current build step ends (up to a few minutes). What is already upscaled is kept. This page updates by itself.</p>'
      : '<p class="lead busy">Building the print PDF: upscaling the pages and painting the cover wrap. This page updates by itself.</p>' +
        '<div class="actions"><button type="button" class="btn" data-act="reopen">Back to Check pages</button></div>';
  } else if (book.status === Status.review) {
    panel = '<p class="lead">The print PDF is ready (' + esc(book.pdfPages || '?') + ' pages). Check the covers and pages below, then send it. Changing a page takes the book back to Check pages.</p><p class="small">' + esc(dpiLine(book.dpi)) + '</p>' +
      '<div class="actions"><button type="button" class="btn btn--primary" data-act="approve">Approve and send to Gelato</button>' +
      '<button type="button" class="btn" data-start>Review one by one</button>' +
      '<a class="btn" href="' + esc(bookUrl(book.pdfKey)) + '" target="_blank" rel="noopener">Open the PDF</a>' +
      '<button type="button" class="btn" data-act="reopen">Back to Check pages</button></div>';
  } else if (book.status === Status.approved) {
    panel = '<p class="lead good">Approved by ' + esc(book.approvedBy || '?') + '. Waiting for the order\'s other books before it goes to Gelato.</p>' + BACK_BUTTON;
  } else if (book.status === Status.submitted) {
    panel = '<p class="lead good">Sent to Gelato as ' + (book.gelatoOrderType === 'draft' ? 'a draft' : 'an order') + ' <code>' + esc(book.gelatoOrderId || '?') + '</code>.</p>' + BACK_BUTTON + GELATO_ASK;
  } else if (book.status === Status.failed) {
    panel = '<p class="lead bad">Stopped while ' + esc(book.resume || 'working') + ': ' + esc(book.error || '') + '. Retry from the card in #orders.</p>';
  }
  const chips = drawn.length
    ? '<ul class="chips"><li>' + drawn.length + ' of ' + UNITS.length + ' pages</li>' +
      (flagged ? '<li class="chip--bad">' + flagged + ' failed the check</li>' : '<li class="chip--ok">All passed the check</li>') +
      (fixing ? '<li class="chip--busy">' + fixing + ' redrawing</li>' : '') +
      '<li data-checked hidden></li></ul>'
    : '';
  const shown = front.concat(data, wrap);
  const json = JSON.stringify({ token, order: book.orderId, item: book.itemId, status: book.status, editable, earlier: book.earlierOrders || [], units: shown, maxNote: MAX_NOTE, minDpi: MIN_DPI, upscale: upscaleConfigured() ? UPSCALE_FACTOR : 0, canUpscale: upscaleConfigured(), usdPerMp: USD_PER_MP }).replace(/</g, '\\u003c');
  return page('Book ' + book.itemId + ' · ' + book.number,
    '<main data-updated="' + esc(book.updatedAt || 0) + '">' +
    '<header class="top"><div><p class="eyebrow">' + esc(book.number) + ' · book ' + esc(book.itemId) + '</p><h1>' + esc(title) + '</h1><p class="meta">' + meta.map(esc).join(' · ') + '</p></div>' + stepsHtml(book.status) + '</header>' +
    '<section class="panel">' + panel + chips + '<p id="msg" role="status"></p></section>' +
    (drawn.length ? '<section class="grid" aria-label="Pages">' + shown.map(cardHtml).join('') + '</section>' : '') +
    '</main>' + VIEWER +
    '<script type="application/json" id="book-data">' + json + '</script><script>' + SCRIPT + '</script>');
}

const VIEWER = `
<dialog id="viewer" aria-label="Page viewer">
  <div class="v" tabindex="-1" autofocus>
    <header class="v__top">
      <div><strong data-v="label"></strong> <span class="v__count" data-v="count"></span></div>
      <div class="v__keys">← → to move · G looks good · Esc to close</div>
      <button type="button" class="v__close" data-close aria-label="Close">✕</button>
    </header>
    <div class="v__stage">
      <button type="button" class="v__nav v__nav--prev" data-step="-1" aria-label="Previous page">‹</button>
      <img data-v="img" alt="">
      <span class="v__busy" data-v="busy" hidden><i aria-hidden="true"></i><span data-v="busytext"></span></span>
      <button type="button" class="v__nav v__nav--next" data-step="1" aria-label="Next page">›</button>
    </div>
    <aside class="v__side">
      <div data-v="status"></div>
      <dl class="v__facts" data-v="facts"></dl>
      <h3>Words on this page</h3>
      <blockquote data-v="text"></blockquote>
      <div data-v="actions"></div>
      <div data-v="versions"></div>
    </aside>
    <nav class="v__strip" data-v="strip" aria-label="All pages"></nav>
  </div>
</dialog>`;

const CSS = `
:root{--bg:#f6f5f1;--card:#fff;--ink:#1d1c1a;--muted:#6b6860;--line:#e4e1d9;--ok:#1f7a4d;--bad:#b42318;--busy:#9a6200;--accent:#1d1c1a}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:1440px;margin:0 auto;padding:28px 24px 64px}
.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px 32px;margin-bottom:20px}
.eyebrow{margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
h1{margin:4px 0;font-size:28px;line-height:1.2;letter-spacing:-.01em}.meta{margin:0;color:var(--muted)}
.steps{display:flex;gap:6px;list-style:none;margin:0;padding:0;font-size:13px;flex-wrap:wrap}
.steps li{padding:5px 10px;border-radius:999px;background:#ebe8e0;color:var(--muted)}
.steps li.done{background:#dfeee5;color:var(--ok)}.steps li.done::before{content:"✓ "}
.steps li.now{background:var(--ink);color:#fff;font-weight:600}
.panel{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:24px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.lead{margin:0 0 12px;font-size:16px;max-width:75ch}.small{margin:0 0 12px;font-size:13px;color:var(--muted)}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.btn{font:inherit;font-weight:500;padding:9px 16px;border:1px solid #cfcbc1;border-radius:10px;background:#fff;color:var(--ink);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;gap:6px;transition:background .15s,border-color .15s}
.btn:hover{border-color:var(--ink)}.btn:disabled{opacity:.45;cursor:default}.btn:focus-visible,.card:focus-visible,.v button:focus-visible{outline:3px solid #8fb7ff;outline-offset:2px}
.btn--primary{background:var(--ink);border-color:var(--ink);color:#fff}.btn--primary:hover{background:#000}
.btn--good{background:var(--ok);border-color:var(--ok);color:#fff}.btn--quiet{border-color:transparent;color:var(--muted)}
.chips{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:14px 0 0;padding:0;font-size:13px}
.chips li{padding:3px 10px;border-radius:999px;background:#f0eee8}.chip--ok{color:var(--ok)}.chip--bad{color:var(--bad);background:#fbeceb!important}.chip--busy{color:var(--busy);background:#fbf3e3!important}
.good{color:var(--ok)}.bad{color:var(--bad)}.busy{color:var(--busy)}
#msg{margin:12px 0 0;font-weight:500}#msg:empty{display:none}
.grid{display:grid;grid-template-columns:repeat(8,1fr);gap:14px}
@media (max-width:1200px){.grid{grid-template-columns:repeat(6,1fr)}}@media (max-width:900px){.grid{grid-template-columns:repeat(4,1fr)}}
.card{all:unset;box-sizing:border-box;cursor:pointer;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column;transition:transform .15s,box-shadow .15s}
.card:hover{transform:translateY(-2px);box-shadow:0 6px 18px rgba(0,0,0,.08)}
.card--spread,.card--page,.card--cover{grid-column:span 2}.card--wrap{grid-column:span 4}.card--empty{padding:14px;color:var(--muted);cursor:default;justify-content:center;min-height:120px}
.thumb{position:relative;display:block;background:#ebe8e0}.thumb img{display:block;width:100%;height:auto}
.thumb--right,.thumb--left{display:flex;background:repeating-linear-gradient(135deg,#efece5 0 8px,#e8e4db 8px 16px)}.thumb--right{justify-content:flex-end}.thumb--right img,.thumb--left img{width:50%}
.tick{position:absolute;top:8px;right:8px;width:26px;height:26px;border-radius:50%;background:var(--ok);color:#fff;font-weight:700;display:none;align-items:center;justify-content:center;font-size:14px;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.card.is-checked .tick{display:flex}.card.is-checked{border-color:#a9d3bb}
.card__foot{display:flex;align-items:center;gap:8px;padding:8px 10px;font-size:13px}.card__label{font-weight:600;margin-right:auto}
.card__dpi{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}.card__dpi.warn{color:var(--busy)}
.badge{font-size:11px;padding:2px 8px;border-radius:999px;white-space:nowrap;background:#efece5;color:var(--muted)}.badge--ok{background:#e6f2eb;color:var(--ok)}.badge--bad{background:#fbeceb;color:var(--bad)}.badge--busy{background:#fbf3e3;color:var(--busy)}
dialog#viewer{border:0;padding:0;margin:0;inset:0;width:100%;height:100%;max-width:none;max-height:none;overflow:hidden;background:#121212;color:#eee}
html:has(dialog[open]){overflow:hidden}
.v:focus{outline:none}
dialog#viewer::backdrop{background:#121212}
.v{display:grid;grid-template-columns:1fr 380px;grid-template-rows:auto 1fr auto;height:100%}
.v__top{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid #2a2a2a}
.v__count{color:#999;margin-left:6px}.v__keys{color:#888;font-size:12px}
.v__close{all:unset;cursor:pointer;width:36px;height:36px;border-radius:50%;display:grid;place-items:center;font-size:18px}.v__close:hover{background:#2a2a2a}
.v__stage{position:relative;display:flex;align-items:center;justify-content:center;min-height:0;padding:16px 64px;touch-action:pan-y}
.v__stage img{max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;box-shadow:0 10px 40px rgba(0,0,0,.5);user-select:none;-webkit-user-drag:none}
.v__nav{all:unset;cursor:pointer;position:absolute;top:50%;transform:translateY(-50%);width:48px;height:48px;border-radius:50%;display:grid;place-items:center;font-size:34px;line-height:1;background:rgba(255,255,255,.08);color:#fff}
.v__nav:hover{background:rgba(255,255,255,.18)}.v__nav--prev{left:10px}.v__nav--next{right:10px}
.v__side{grid-row:2;grid-column:2;overflow-y:auto;overscroll-behavior:contain;min-height:0;padding:16px 18px;border-left:1px solid #2a2a2a;background:#181818}
.v__side h3{margin:16px 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#999}
.v__side blockquote{margin:0;padding:10px 12px;background:#222;border-radius:8px;white-space:pre-wrap;font-size:14px;line-height:1.5}
.v__facts{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;margin:12px 0 0;font-size:13px;font-variant-numeric:tabular-nums}.v__facts:empty{display:none}.v__facts dt{color:#999}.v__facts dd{margin:0}.v__side .btn--small{padding:5px 12px;font-size:13px;margin-top:4px}.v__facts .ok,.v__ver .ok{color:#8fdcae}.v__facts .warn{color:#f5c66b}.v__ver .muted{color:#a0a0a0}
.v__state{padding:10px 12px;border-radius:8px;font-size:14px}.v__state--ok{background:#163222;color:#8fdcae}.v__state--bad{background:#3a1715;color:#ffb3ab}.v__state--busy{background:#3a2c10;color:#f5c66b}
.v__side .btn{background:#262626;color:#eee;border-color:#3a3a3a}.v__side .btn:hover{border-color:#888}.v__side .btn--good{background:var(--ok);border-color:var(--ok);color:#fff}
.v__side .actions{margin-top:12px}.v__side form{display:flex;flex-direction:column;align-items:flex-start;gap:10px}
.v__cost{display:block;margin-top:4px;font-size:12px;color:#a0a0a0}
.v__stage img.is-pick{object-fit:cover;outline:2px dashed #f5c66b;outline-offset:4px}
.v__stage img.is-busy{animation:redraw 1.6s ease-in-out infinite alternate}
@keyframes redraw{from{filter:brightness(.55) saturate(.6);box-shadow:0 0 0 2px rgba(245,198,107,.25),0 10px 40px rgba(0,0,0,.5)}to{filter:brightness(.8) saturate(.85);box-shadow:0 0 0 2px rgba(245,198,107,.9),0 0 36px rgba(245,198,107,.35)}}
.v__busy{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);display:flex;align-items:center;gap:10px;padding:10px 18px;border-radius:999px;background:rgba(18,18,18,.78);color:#f5c66b;font-size:15px;font-weight:600;pointer-events:none}.v__busy[hidden]{display:none}
.v__busy i{width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin .8s linear infinite}
.v__fixnote{margin-top:8px;font-size:13px;color:#d9b977}.v__fixnote summary{cursor:pointer;color:#f5c66b}.v__fixnote[open]{white-space:pre-wrap}
.thumb--busy img{filter:brightness(.7) saturate(.7)}
.thumb--busy::after{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,rgba(255,236,190,.55) 50%,transparent 70%) 0 0/250% 100%;animation:sweep 1.6s linear infinite}
@keyframes sweep{from{background-position:150% 0}to{background-position:-100% 0}}
.btn.is-busy::before{content:'';width:12px;height:12px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.btn.is-busy::before,.v__busy i{animation-duration:2.4s}.v__stage img.is-busy{animation:none;filter:brightness(.65)}.thumb--busy::after{animation:none}}
dialog.ask{max-width:440px;border:1px solid var(--line);border-radius:14px;padding:20px 22px;box-shadow:0 20px 60px rgba(0,0,0,.25)}dialog.ask::backdrop{background:rgba(0,0,0,.35)}dialog.ask p{margin:0 0 14px;line-height:1.5}dialog.ask [hidden]{display:none}
.v__note{margin:12px 0 0;font-size:13px;line-height:1.45;color:#a8a8a8}.v__side [data-vmsg]{margin:10px 0 0;font-size:14px;color:#ff9b90}
.v__side textarea{font:inherit;width:100%;min-height:84px;padding:10px;border-radius:8px;border:1px solid #3a3a3a;background:#111;color:#eee;resize:vertical}.v__side textarea::placeholder{color:#8d8d8d}
.v__side textarea:focus{outline:2px solid #8fb7ff;border-color:transparent}
.v__vers{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
.v__ver{margin:0;border:2px solid #333;border-radius:8px;overflow:hidden;background:#202020;font-size:12px}.v__ver--on{border-color:#4caf7d}
.v__ver img{display:block;width:100%;height:auto}.v__ver figcaption{padding:6px 8px;display:flex;flex-direction:column;gap:4px}
.v__ver button{all:unset;cursor:pointer;text-align:center;padding:4px;border-radius:6px;background:#333}.v__ver button:hover{background:#444}
.v__vbtns{display:flex;gap:6px}.v__vbtns button{flex:1}.v__ver .v__del{background:transparent;box-shadow:inset 0 0 0 1px #5a2a26;color:#ffb3ab}.v__ver .v__del:hover{background:#3a1715}.v__ver button:focus-visible{outline:2px solid #8fb7ff}
.v__strip{grid-column:1/-1;display:flex;gap:6px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin;min-height:72px;scrollbar-color:#444 transparent;padding:8px 12px;border-top:1px solid #2a2a2a;background:#0d0d0d}
.v__strip button{all:unset;cursor:pointer;flex:0 0 auto;height:52px;border-radius:5px;overflow:hidden;border:2px solid transparent;position:relative;opacity:.65}
.v__strip button:hover{opacity:1}.v__strip button.on{border-color:#fff;opacity:1}
.v__strip button{width:52px}.v__strip .s--spread{width:104px}.v__strip .s--wrap{width:112px}
.v__strip img{height:100%;width:100%;object-fit:cover;display:block;background:#1e1e1e}
.v__strip i{position:absolute;bottom:3px;right:3px;width:9px;height:9px;border-radius:50%;border:1px solid #0d0d0d}
.v__strip i.ok{background:#4caf7d}.v__strip i.bad{background:#ff6b5e}.v__strip i.busy{background:#f5c66b}
@media (max-width:900px){
  main{padding:20px 14px 48px}h1{font-size:23px}.grid{gap:10px}
  .v{grid-template-columns:1fr;grid-template-rows:auto 44vh auto auto;overflow-y:auto;overscroll-behavior:contain}
  .v__stage{padding:10px 8px}.v__nav{width:40px;height:40px;font-size:28px;background:rgba(0,0,0,.45)}
  .v__side{grid-row:3;grid-column:1;border-left:0;border-top:1px solid #2a2a2a;overflow:visible;min-height:auto}
  .v__strip{grid-row:4;position:sticky;bottom:0}.v__keys{display:none}
}
@media (max-width:600px){.grid{grid-template-columns:repeat(2,1fr)}.card--wrap{grid-column:span 2}}
@media (prefers-reduced-motion:reduce){.card{transition:none}.card:hover{transform:none}}
`;

const SCRIPT = `
(() => {
  const data = JSON.parse(document.getElementById('book-data').textContent);
  const main = document.querySelector('main');
  const units = data.units.filter((u) => u.img);
  const pages = units.filter((u) => !u.cover);
  const store = 'btk-review:' + data.order + ':' + data.item;
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(store) || '{}'); } catch (e) {}
  const checked = (u) => seen[u.id] === u.key;
  const msg = document.getElementById('msg');
  const say = (t, cls) => { msg.textContent = t; msg.className = cls || 'busy'; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const dlg = document.getElementById('viewer');
  const $ = (n) => dlg.querySelector('[data-v="' + n + '"]');
  let at = 0;

  function reloadAt(id) {
    history.replaceState(null, '', location.pathname + location.search + (id ? '#p=' + id : ''));
    location.reload();
  }
  async function act(body, id, label) {
    say(label || 'Working…');
    const res = await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ t: data.token }, body)) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok && out.ask) { say(''); askGelato(out.ask); return false; }
    if (!res.ok) { say(out.error || 'Failed (' + res.status + ')', 'bad'); vsay(out.error || 'Failed (' + res.status + ')'); return false; }
    reloadAt(id);
    return true;
  }
  // Asks what happens to a sent book's Gelato order, then goes back with that choice.
  function askGelato(ask) {
    const d = document.getElementById('gelato-ask');
    if (!d) return say(ask.text, 'bad');
    d.querySelector('[data-ask-text]').textContent = ask.text;
    d.querySelector('[data-gelato="delete"]').hidden = ask.kind !== 'draft';
    d.querySelector('[data-gelato="keep"]').textContent = ask.kind === 'draft' ? 'Keep the draft and go back' : 'Edit anyway';
    d.addEventListener('close', () => { document.querySelectorAll('[data-act="reopen"]').forEach((x) => { x.disabled = false; }); }, { once: true });
    d.showModal();
  }
  function vsay(t) { const n = dlg.querySelector('[data-vmsg]'); if (n) { n.textContent = t; n.hidden = !t; } }

  function paintChecks() {
    let n = 0;
    for (const u of pages) {
      const on = checked(u);
      if (on) n++;
      const card = document.querySelector('[data-open="' + u.id + '"]');
      if (card) card.classList.toggle('is-checked', on);
    }
    const chip = document.querySelector('[data-checked]');
    if (chip && data.editable) { chip.hidden = false; chip.textContent = 'You checked ' + n + ' of ' + pages.length; chip.className = n === pages.length ? 'chip--ok' : ''; }
    return n;
  }

  const noteHtml = (note) => '<details class="v__fixnote"><summary>Your note</summary>' + esc(note) + '</details>';

  function stateHtml(u) {
    if (u.cover) return '<div class="v__state">' + esc(u.note) + '</div>';
    if (u.kind === 'wrap' && u.upscaling) return '<div class="v__state v__state--busy">Upscaling the wrap ×' + u.upscaling + ' for print, then building the PDF again. A few minutes; this page updates by itself.</div>';
    if (u.kind === 'wrap') return u.fixing
      ? '<div class="v__state v__state--busy">Painting the wrap again. About 5 minutes, then the PDF is built again; this page updates by itself.' + noteHtml(u.fixing) + '</div>'
      : '<div class="v__state">' + esc(u.note) + '</div>';
    if (u.upscaling) return '<div class="v__state v__state--busy">Upscaling ×' + u.upscaling + ' to ' + data.minDpi + ' dpi. It takes about a minute; this page updates by itself.</div>';
    if (u.fixing) return '<div class="v__state v__state--busy">Redrawing. About 1 to 2 minutes; this page updates by itself.' + noteHtml(u.fixing) + '</div>';
    if (u.error) return '<div class="v__state v__state--bad">The last redraw failed (' + esc(u.error) + '). Try again.</div>';
    if (u.flag) return '<div class="v__state v__state--bad">Failed the automatic check: ' + esc(u.flag) + '</div>';
    return '<div class="v__state v__state--ok">Passed the automatic check' + (checked(u) ? '. You marked it good.' : '') + '</div>';
  }

  function actionsHtml(u) {
    const download = '<a class="btn" href="?t=' + encodeURIComponent(data.token) + '&download=' + u.id + '">Download</a>';
    if (u.cover) return '<div class="actions"><a class="btn" href="' + esc(u.img) + '" target="_blank" rel="noopener">Open full size</a></div>';
    if (!data.editable || u.locked || u.fixing) return '<div class="actions">' + download + '</div>';
    const wrap = u.kind === 'wrap';
    return '<div class="actions"><button type="button" class="btn btn--good" data-good>' + (checked(u) ? 'Marked good · next' : 'Looks good · next') + '</button>' + download +
      '<label class="btn">Replace…<input type="file" accept="image/jpeg,image/png,image/webp" data-replace hidden></label></div>' +
      (wrap
        ? '<h3>Fix the cover wrap</h3><form data-fix><textarea name="note" maxlength="' + data.maxNote + '" placeholder="What to change around the covers, e.g. make the spine darker, remove the line in the middle"></textarea><button class="btn">Paint again with this fix</button></form>' +
          '<p class="v__note">A change builds the PDF again; the pages stay as they are.</p>'
        : '<h3>Fix this page</h3><form data-fix><textarea name="note" maxlength="' + data.maxNote + '" placeholder="What to change, e.g. make him smile, fix the spelling of hockey, remove the second dog"></textarea><button class="btn">Redraw with this fix</button></form>' +
          (data.status === 'review' ? '<p class="v__note">The PDF is already built. A change takes the book back to Check pages; build the PDF again after.</p>' : '')) +
      '<p class="bad" data-vmsg hidden></p>';
  }

  const dpiOf = (u, w) => (u.perPx && w ? Math.round(w * u.perPx) : 0);
  const when = (t) => (t ? new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const grade = (d) => (d >= data.minDpi ? 'ok' : 'warn');
  // Size and print resolution of the image on show, read from the loaded file.
  function factsHtml(u, w, h) {
    const v = u.versions.find((x) => x.current);
    const d = dpiOf(u, w);
    const rows = [['Size', w + ' × ' + h + ' px']];
    // The dpi it prints at: measured in the built PDF (a page's upscaled
    // print copy, like the card shows), else the image on show.
    const shownDpi = u.pdfDpi || d;
    if (shownDpi) rows.push(['Resolution', '<span class="' + grade(shownDpi) + '">' + shownDpi + ' dpi</span>' + (u.upscaled && !u.printFile ? ', upscaled for print' : '')]);
    const low = shownDpi && shownDpi < data.minDpi && !u.pending;
    if (low && data.canUpscale && data.editable && !u.cover && !u.locked && !u.fixing && !u.upscaling) {
      // fal bills the output megapixels; the upscale starts from the drawn image and aims 2% over the target.
      const k = (data.minDpi * 1.02) / (d || shownDpi);
      const cost = ((w * k) * (h * k) / 1e6) * data.usdPerMp;
      rows.push(['', '<button type="button" class="btn btn--small" data-upscale>Upscale to ' + data.minDpi + ' dpi</button><span class="v__cost">Costs ' + (cost < 0.01 ? 'under $0.01' : 'about $' + cost.toFixed(2)) + '</span>']);
    }
    if (v) rows.push(['Made', esc(v.source) + (v.by ? ' (' + esc(v.by) + ')' : '') + (v.at ? ', ' + esc(when(v.at)) : '')]);
    if (v && v.cost) rows.push(['Cost', '$' + v.cost.toFixed(2)]);
    return rows.map(([k, val]) => '<dt>' + k + '</dt><dd>' + val + '</dd>').join('');
  }
  // Fills each version's size once its image has loaded.
  function sizeVersions(u) {
    dlg.querySelectorAll('[data-dims]').forEach((n) => {
      const img = n.closest('figure').querySelector('img');
      const fill = () => { const d = dpiOf(u, img.naturalWidth); n.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' px' + (d ? ' · ' + d + ' dpi' : ''); };
      if (img.complete && img.naturalWidth) fill(); else img.addEventListener('load', fill, { once: true });
    });
  }

  function versionsHtml(u) {
    if (!u.versions.length) return '';
    if (u.versions.length < 2) return '';
    return '<h3>Versions (' + u.versions.length + ')</h3><div class="v__vers">' + u.versions.map((v) =>
      '<figure class="v__ver' + (v.current ? ' v__ver--on' : '') + '"><img loading="lazy" src="' + esc(v.url) + '" alt="">' +
      '<figcaption><span>' + v.n + '. ' + esc(v.source) + (v.note ? ': “' + esc(v.note.length > 70 ? v.note.slice(0, 67) + '…' : v.note) + '”' : '') + '</span>' +
      '<span class="muted" data-dims></span>' + (v.at ? '<span class="muted">' + esc(when(v.at)) + (v.by ? ', ' + esc(v.by) : '') + (v.cost ? ', $' + v.cost.toFixed(2) : '') + '</span>' : '') +
      '<span>' + (v.ok ? 'Passed' : 'Failed: ' + esc(v.problems || 'not checked')) + '</span>' +
      (v.current ? '<strong>In use</strong>' : data.editable && !u.fixing && !u.locked ? '<span class="v__vbtns"><button type="button" data-use="' + esc(v.key) + '">Use this</button>' +
        (v.upload ? '<button type="button" class="v__del" data-del="' + esc(v.key) + '">Delete</button>' : '') + '</span>' : '') +
      '</figcaption></figure>').join('') + '</div>';
  }

  function stripHtml() {
    return units.map((u, i) => '<button type="button" class="s--' + u.kind + '" data-go="' + i + '" title="' + esc(u.label) + '"><img loading="lazy" src="' + esc(u.img) + '" alt="' + esc(u.label) + '">' +
      '<i class="' + (u.fixing ? 'busy' : u.flag || u.error ? 'bad' : checked(u) ? 'ok' : '') + '"></i></button>').join('');
  }

  // A replacement image picked but not sent yet.
  let pick = null;
  function dropPick() { if (pick) { URL.revokeObjectURL(pick.url); pick = null; } }

  function show(i) {
    dropPick();
    at = (i + units.length) % units.length;
    const u = units[at];
    $('label').textContent = u.label;
    $('count').textContent = (at + 1) + ' of ' + units.length;
    const img = $('img');
    img.classList.remove('is-pick');
    img.style.aspectRatio = '';
    $('facts').innerHTML = '';
    img.onload = () => { if (units[at] === u) $('facts').innerHTML = factsHtml(u, img.naturalWidth, img.naturalHeight); };
    img.src = u.img;
    img.alt = u.label;
    const busy = u.upscaling ? 'Upscaling…' : u.fixing ? (u.kind === 'wrap' ? 'Painting…' : 'Redrawing…') : '';
    img.classList.toggle('is-busy', Boolean(busy));
    $('busy').hidden = !busy;
    $('busytext').textContent = busy;
    $('status').innerHTML = stateHtml(u);
    $('text').textContent = u.cover || u.kind === 'wrap' ? 'The words are part of the cover art.' : u.text || 'No words on this ' + (u.kind === 'back' ? 'cover.' : 'page.');
    $('actions').innerHTML = actionsHtml(u);
    $('versions').innerHTML = versionsHtml(u);
    sizeVersions(u);
    $('strip').innerHTML = stripHtml();
    const on = $('strip').querySelector('[data-go="' + at + '"]');
    if (on) { on.classList.add('on'); on.scrollIntoView({ block: 'nearest', inline: 'center' }); }
    history.replaceState(null, '', location.pathname + location.search + '#p=' + u.id);
    const next = units[(at + 1) % units.length];
    new Image().src = next.img;
  }

  function open(id) {
    const i = Math.max(0, units.findIndex((u) => u.id === id));
    if (!dlg.open) dlg.showModal();
    show(i);
  }
  function close() {
    dlg.close();
  }
  dlg.addEventListener('close', () => { history.replaceState(null, '', location.pathname + location.search); paintChecks(); });

  function markGood() {
    const u = units[at];
    seen[u.id] = u.key;
    try { localStorage.setItem(store, JSON.stringify(seen)); } catch (e) {}
    paintChecks();
    const rest = units.findIndex((x, i) => i > at && !x.cover && !checked(x));
    const first = units.findIndex((x) => !x.cover && !checked(x));
    if (rest >= 0) show(rest);
    else if (first >= 0) show(first);
    else { close(); say('Every page is marked good. Approve the pages to build the PDF.', 'good'); }
  }

  document.addEventListener('click', (e) => {
    const t = e.target;
    const card = t.closest('[data-open]');
    if (card) return open(card.dataset.open);
    if (t.closest('[data-start]')) { const first = pages.find((u) => !checked(u)) || units[0]; return open(first.id); }
    if (t.closest('[data-close]')) return close();
    const step = t.closest('[data-step]');
    if (step) return show(at + Number(step.dataset.step));
    const go = t.closest('[data-go]');
    if (go) return show(Number(go.dataset.go));
    if (t.closest('[data-good]')) return markGood();
    if (t.closest('[data-pick-cancel]')) return show(at);
    const ok = t.closest('[data-pick-ok]');
    if (ok) return sendPick(ok);
    const upb = t.closest('[data-upscale]');
    if (upb) { upb.disabled = true; return act({ action: 'upscale', unit: units[at].id }, units[at].id, 'Starting the upscale…'); }
    const del = t.closest('[data-del]');
    if (del) { if (!confirm('Delete this uploaded image? It cannot be brought back.')) return; del.disabled = true; return act({ action: 'delete', unit: units[at].id, version: del.dataset.del }, units[at].id, 'Deleting…'); }
    const use = t.closest('[data-use]');
    if (use) { use.disabled = true; return act({ action: 'use', unit: units[at].id, version: use.dataset.use }, units[at].id, 'Switching version…'); }
    const choice = t.closest('[data-gelato]');
    if (choice) { choice.closest('dialog').close(); return act({ action: 'reopen', gelato: choice.dataset.gelato }, ''); }
    if (t.closest('[data-ask-cancel]')) return t.closest('dialog').close();
    const b = t.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'approve' && !confirm(data.earlier.length ? 'Send this book to Gelato as a NEW order? The earlier order (' + data.earlier.join(', ') + ') stays as it is, so this is a reprint.' : 'Send this book to Gelato?')) return;
    if (b.dataset.act === 'reopen' && data.status === 'review' && !confirm('Go back to Check pages? The PDF is built again after your changes; pages already upscaled are kept.')) return;
    if (b.dataset.act === 'approve-pages') {
      const left = pages.length - paintChecks();
      if (left && !confirm(left + ' page' + (left > 1 ? 's are' : ' is') + ' not marked good yet. Build the PDF anyway?')) return;
    }
    b.disabled = true;
    act({ action: b.dataset.act }, '');
  });

  document.addEventListener('submit', (e) => {
    const f = e.target.closest('form[data-fix]');
    if (!f) return;
    e.preventDefault();
    const note = f.note.value.trim();
    if (!note) return vsay('Write what to change first.');
    f.querySelector('button').disabled = true;
    act({ action: 'fix', unit: units[at].id, note }, units[at].id, 'Starting the redraw…');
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
  // Shows the picked image in the viewer, cut to the page's shape, until it is confirmed or cancelled.
  document.addEventListener('change', (e) => {
    const input = e.target.closest('input[data-replace]');
    if (!input || !input.files[0]) return;
    const u = units[at];
    const img = $('img');
    const shape = img.naturalWidth && img.naturalHeight ? img.naturalWidth + ' / ' + img.naturalHeight : '';
    dropPick();
    pick = { file: input.files[0], url: URL.createObjectURL(input.files[0]), id: u.id };
    vsay('');
    img.onload = () => {
      if (!pick || pick.id !== u.id) return;
      const w = img.naturalWidth, h = img.naturalHeight;
      const rows = [['Your file', w + ' × ' + h + ' px']];
      if (u.kind === 'wrap') rows.push(['In the PDF', 'resized to the current wrap']);
      else { const d = dpiOf(u, w); if (d) rows.push(['Resolution', '<span class="' + grade(d) + '">' + d + ' dpi</span>']); }
      $('facts').innerHTML = rows.map(([k, val]) => '<dt>' + k + '</dt><dd>' + val + '</dd>').join('');
    };
    img.onerror = () => { vsay('Could not read that image. Use JPEG, PNG or WebP.'); show(at); };
    img.classList.add('is-pick');
    if (shape) img.style.aspectRatio = shape;
    img.src = pick.url;
    $('status').innerHTML = '<div class="v__state v__state--busy">Your image, not saved yet. It is cut from the centre to this ' + (u.kind === 'wrap' ? 'wrap' : 'page') + '’s shape, as shown.</div>';
    $('actions').innerHTML = '<div class="actions"><button type="button" class="btn btn--good" data-pick-ok>Use this image</button><button type="button" class="btn" data-pick-cancel>Cancel</button></div><p class="bad" data-vmsg hidden></p>';
    $('versions').innerHTML = '';
    input.value = '';
  });
  async function sendPick(btn) {
    const p = pick;
    if (!p) return;
    const cancel = dlg.querySelector('[data-pick-cancel]');
    btn.disabled = true; if (cancel) cancel.disabled = true;
    btn.classList.add('is-busy'); btn.textContent = 'Uploading…';
    const fail = (t) => { vsay(t); btn.disabled = false; if (cancel) cancel.disabled = false; btn.classList.remove('is-busy'); btn.textContent = 'Use this image'; };
    try {
      vsay('');
      const body = await fit(p.file);
      btn.textContent = 'Checking…';
      const res = await fetch(location.pathname + '?t=' + encodeURIComponent(data.token) + '&unit=' + encodeURIComponent(p.id), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) return fail(out.error || 'Upload failed (' + res.status + ')');
      btn.textContent = 'Saved, reloading…';
      reloadAt(p.id);
    } catch (err) { fail('Could not send that image: ' + err.message); }
  }

  document.addEventListener('keydown', (e) => {
    if (!dlg.open || /TEXTAREA|INPUT/.test(e.target.tagName)) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); show(at + 1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); show(at - 1); }
    if ((e.key === 'g' || e.key === 'G') && !pick && data.editable && !units[at].cover && !units[at].fixing) markGood();
  });

  // Swipe between pages on touch screens.
  const stage = dlg.querySelector('.v__stage');
  let x0 = null;
  stage.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse') x0 = e.clientX; });
  stage.addEventListener('pointerup', (e) => {
    if (x0 === null) return;
    const dx = e.clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 50) show(at + (dx < 0 ? 1 : -1));
  });

  paintChecks();
  // Cards show the print resolution: measured in the PDF, else from the file.
  units.forEach((u) => {
    const n = document.querySelector('[data-open="' + u.id + '"] [data-dpi]');
    const img = document.querySelector('[data-open="' + u.id + '"] img');
    if (!n || !img) return;
    const fill = () => { const d = u.pdfDpi || dpiOf(u, img.naturalWidth); if (d) { n.textContent = d + ' dpi'; n.classList.toggle('warn', d < data.minDpi); } };
    if (img.complete && img.naturalWidth) fill(); else img.addEventListener('load', fill, { once: true });
  });
  const hash = /^#p=([a-z0-9]+)$/.exec(location.hash);
  if (hash && units.some((u) => u.id === hash[1])) open(hash[1]);

  // Updates when the book changes (a redraw lands, the PDF is built), unless a note is being typed.
  // Checked every 20 s and on returning to the tab: each check is a function call.
  const check = async () => {
    if (document.hidden || [...document.querySelectorAll('textarea')].some((t) => t.value.trim())) return;
    const res = await fetch(location.pathname + '?t=' + encodeURIComponent(data.token) + '&state=1').catch(() => null);
    const s = res && res.ok ? await res.json() : null;
    if (s && String(s.updatedAt) !== main.dataset.updated) location.reload();
  };
  setInterval(check, 20000);
  document.addEventListener('visibilitychange', check);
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
      const art = q.download === 'wrap' ? book.wrapKey : (book.art || {})[String(q.download)];
      if (!art) return send(res, 404, { error: 'no-such-page' });
      const got = await fetch(publicUrl(art), { signal: AbortSignal.timeout(20000) });
      if (!got.ok) return send(res, 502, { error: 'image-unavailable' });
      res.setHeader('Content-Disposition', 'attachment; filename="' + book.number + '-' + itemId + '-' + String(q.download).replace(/[^a-z0-9]/gi, '') + '.jpg"');
      return send(res, 200, Buffer.from(await got.arrayBuffer()), 'image/jpeg');
    }
    const goingBack = book.status === Status.building && Boolean(await redis.get(backKey(key)));
    return send(res, 200, renderReview(book, token, { goingBack }), 'text/html; charset=utf-8');
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method-not-allowed' });

  try {
    if (!isJson) {
      const buffer = Buffer.isBuffer(req.body) ? req.body : await rawBody(req);
      if (!buffer.length || buffer.length > MAX_UPLOAD) return send(res, 413, { error: 'The image must be under ' + Math.floor(MAX_UPLOAD / 1e6) + ' MB.' });
      if (q.unit === 'wrap') await replaceWrap(redis, key, buffer, BY);
      else await replaceUnit(redis, key, String(q.unit || ''), buffer, BY);
      return send(res, 200, { ok: true });
    }
    const unit = String(body.unit || '');
    switch (body.action) {
      case 'fix': await (unit === 'wrap' ? queueWrapFix(redis, key, body.note, BY) : queueFix(redis, key, unit, body.note, BY)); break;
      case 'use': await (unit === 'wrap' ? pickWrap(redis, key, body.version) : pickVersion(redis, key, unit, body.version)); break;
      case 'upscale': await queueUpscale(redis, key, unit, BY); break;
      case 'delete': await deleteUpload(redis, key, unit, body.version); break;
      case 'approve-pages': await approvePages(redis, key, BY); break;
      case 'reopen': await reopenPages(redis, key, { gelato: body.gelato === 'delete' || body.gelato === 'keep' ? body.gelato : '' }); break;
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
    if (err && err.refused) return send(res, 409, { error: err.message, ...(err.ask ? { ask: err.ask } : {}) });
    if (err && err.message === 'book-busy') return send(res, 409, { error: 'The book is busy, try again in a moment.' });
    throw err;
  }
}
