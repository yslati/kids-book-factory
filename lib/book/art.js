// One unit of artwork (a page, a facing pair or the back cover): drawn by the
// GPT Image model from the approved cover, the child's photo, the product's
// interior sample and the previous unit, with the page's words lettered into
// the picture; then read back by a vision model to catch misspellings.

import sharp from 'sharp';
import { DEFAULT_OPENAI_MODEL, costOf, editWithOpenAI } from '../openai.js';
import { unitAspect, unitLabel } from './spec.js';

const API_BASE = 'https://api.openai.com/v1';
export const DEFAULT_CHECK_MODEL = 'gpt-5.4-mini';
const IMAGE_TIMEOUT_MS = 200000;
const CHECK_TIMEOUT_MS = 60000;

const settings = () => ({
  model: process.env.BOOK_IMAGE_MODEL || DEFAULT_OPENAI_MODEL,
  quality: process.env.BOOK_IMAGE_QUALITY || 'high',
  spreadSize: process.env.BOOK_SPREAD_SIZE || '1536x1024',
  pageSize: process.env.BOOK_PAGE_SIZE || '1024x1024'
});

function sizeOf(unit) {
  const s = settings();
  return unit.kind === 'spread' ? s.spreadSize : s.pageSize;
}

// The share of the drawn height kept once a spread is cut to 2:1.
function keptShare(size, aspect) {
  const [w, h] = size.split('x').map(Number);
  return Math.min(1, w / aspect / h);
}

// The prompt for one unit. item is the order sheet item, plan the story plan,
// shown the unit's { text, scene }.
export function artPrompt(item, plan, unit, shown, { hasPrevious = false } = {}) {
  const name = item.child_name || 'the child';
  const lang = item.language || 'English';
  const size = sizeOf(unit);
  const kept = keptShare(size, unitAspect(unit));
  const lines = [
    'Flat print artwork for one ' + (unit.kind === 'spread' ? 'double-page spread' : unit.kind === 'back' ? 'back cover' : 'single page') + ' (' + unitLabel(unit) + ') of the personalised picture book "' + (plan.title || item.product_title) + '".',
    'Reference images: 1) the approved front cover: the hero\'s likeness, outfit and the book\'s art style; 2) a photo of ' + name + ', for likeness only; 3) a photo of a printed sample spread of this book: copy its illustration style, palette, lighting, character placement and its lettering (type size, colour and placement), but draw flat artwork only, never the photographed book, its edges, props, table or shadows' + (hasPrevious ? '; 4) the previous page of this book: keep the hero, companions, clothing and props consistent with it.' : '.'),
    'Hero: ' + name + '. Look on every page: ' + (plan.hero_look || 'as on the cover') + '.',
    plan.companions.length ? 'Recurring companions: ' + plan.companions.map((c) => c.name + ' (' + c.look + ')').join('; ') + '.' : '',
    'Scene: ' + shown.scene,
    'Only the hero and the companions above may appear. No family members, parents or siblings are ever drawn; keep them off-page.'
  ];
  if (unit.kind === 'spread') {
    lines.push('Layout: one continuous scene across both pages. The fold runs down the vertical centre line: keep every face, hand and letter well clear of it. The story text sits on the LEFT page, the main action on the RIGHT page.');
  }
  if (unit.kind === 'back') {
    lines.push('Layout: a calm back cover in the same style. Keep the lower right corner plain (a barcode is printed there). No title, logo or price.');
  }
  if (shown.text) {
    lines.push('Letter this text into the artwork exactly as written, in ' + lang + ', every letter and accent correct, nothing added, nothing left out, in clear readable children\'s-book lettering like the sample:');
    lines.push('"""\n' + shown.text + '\n"""');
  } else {
    lines.push('No words or letters anywhere in the picture.');
  }
  const margin = kept < 1 ? 'The top and bottom ' + Math.round(((1 - kept) / 2) * 100) + '% of the image will be cut off: keep all text, faces and key action inside the middle band. ' : '';
  lines.push(margin + 'Keep text and faces at least 6% away from every outer edge (trim). Fill the whole canvas edge to edge, no borders or frames.');
  return lines.filter(Boolean).join('\n');
}

// The drawn image cut to the unit's shape (centre crop), as a JPEG buffer.
export async function cutToUnit(buffer, unit) {
  const aspect = unitAspect(unit);
  const img = sharp(buffer);
  const { width, height } = await img.metadata();
  let w = width;
  let h = Math.round(width / aspect);
  if (h > height) {
    h = height;
    w = Math.round(height * aspect);
  }
  return img
    .extract({ left: Math.floor((width - w) / 2), top: Math.floor((height - h) / 2), width: w, height: h })
    .jpeg({ quality: 92 })
    .toBuffer();
}

// Draws one unit: resolves { jpeg, cost }.
export async function drawUnit(item, plan, unit, shown, { previousUrl = '', edit = editWithOpenAI } = {}) {
  const s = settings();
  const refs = [
    { url: item.assets.front_cover, label: 'cover' },
    { url: item.assets.child_photo, label: 'photo' },
    { url: item.assets.interior_reference, label: 'interior sample' }
  ].filter((r) => r.url);
  if (previousUrl) refs.push({ url: previousUrl, label: 'previous page' });
  const prompt = artPrompt(item, plan, unit, shown, { hasPrevious: Boolean(previousUrl) });
  const out = await edit(refs, prompt, { model: s.model, quality: s.quality, size: sizeOf(unit), timeoutMs: IMAGE_TIMEOUT_MS });
  const raw = Buffer.from(String(out.url).replace(/^data:[^,]+,/, ''), 'base64');
  return { jpeg: await cutToUnit(raw, unit), cost: out.cost == null ? costOf(out.usage) : out.cost };
}

const CHECK_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'lettering_check',
    strict: true,
    schema: {
      type: 'object', additionalProperties: false, required: ['matches', 'read_text', 'problems'],
      properties: { matches: { type: 'boolean' }, read_text: { type: 'string' }, problems: { type: 'string' } }
    }
  }
};

// Reads the lettering back: { ok, problems }. A page meant to have no words
// passes when none are drawn.
export async function checkLettering(jpeg, expected, { language = 'English', childName = '', fetchImpl = fetch, model = process.env.BOOK_CHECK_MODEL || DEFAULT_CHECK_MODEL } = {}) {
  const ask = [
    'This is a page of a printed children\'s book in ' + language + '.',
    expected
      ? 'The lettering must read exactly:\n"""\n' + expected + '\n"""\nTranscribe the lettering you see, then say whether it matches word for word (spelling, accents, missing or extra words, the name "' + childName + '"). Ignore line breaks, capitalisation of the first letter of a line and differences in quote marks.'
      : 'The picture must contain no words or letters. matches is true only if there are none.',
    'matches is false too if any letter is cut in half, unreadable, or crosses the centre fold of a double page. problems: what is wrong, or an empty string.'
  ].join('\n');
  const res = await fetchImpl(API_BASE + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      reasoning_effort: 'low',
      response_format: CHECK_SCHEMA,
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64'), detail: 'high' } },
        { type: 'text', text: ask }
      ] }]
    }),
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error('check-openai-' + res.status);
  const json = await res.json();
  const answer = JSON.parse(String(json.choices[0].message.content || '{}'));
  return { ok: answer.matches === true, problems: String(answer.problems || (answer.matches ? '' : 'reads: ' + answer.read_text)).slice(0, 300) };
}
