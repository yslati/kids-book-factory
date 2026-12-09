// One unit of artwork (a page, a facing pair or the back cover): drawn by the
// GPT Image model from the approved cover, the child's photo, the product's
// interior sample and the previous unit, with the page's words lettered into
// the picture; then inspected by a vision model (wording, family rule,
// anatomy, mockup effects) as the BookToKids Complete Production Rules ask.

import sharp from 'sharp';
import { DEFAULT_OPENAI_MODEL, costOf, editWithOpenAI, refusal } from '../openai.js';
import { unitAspect, unitLabel } from './spec.js';

const API_BASE = 'https://api.openai.com/v1';
export const DEFAULT_CHECK_MODEL = 'gpt-5.4-mini';
const IMAGE_TIMEOUT_MS = 200000;
const CHECK_TIMEOUT_MS = 60000;

const settings = () => ({
  model: process.env.BOOK_IMAGE_MODEL || DEFAULT_OPENAI_MODEL,
  quality: process.env.BOOK_IMAGE_QUALITY || 'high',
  spreadSize: process.env.BOOK_SPREAD_SIZE || '2048x1024',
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
// shown the unit's { text, scene }. Everything the same for the whole book
// comes first and the unit's own part last, so OpenAI can reuse the cached
// prefix across the book's 18 requests.
export function artPrompt(item, plan, unit, shown, { hasPrevious = false } = {}) {
  const name = item.child_name || 'the child';
  const lang = item.language || 'English';
  const size = sizeOf(unit);
  const kept = keptShare(size, unitAspect(unit));
  const lines = [
    'Flat print artwork for the personalised picture book "' + (plan.title || item.product_title) + '".',
    'Reference images: 1) the approved front cover: the hero\'s likeness, outfit and the book\'s art style; 2) a photo of ' + name + ', for likeness only; 3) a photo of a printed sample spread of this book: copy its illustration style, palette, lighting, character placement and its lettering (type size, colour and placement), but draw flat artwork only, never the photographed book, its edges, props, table or shadows.',
    'Hero: ' + name + ', recognisably the same child as in the photo and on the cover: about 90% realistic human features with 10% gentle storybook finish, matching the cover\'s rendering (never a generic cartoon). Keep the face shape, skin tone, hairstyle and hairline, eye shape and colour, eyebrows, nose, lips and natural smile; believable age, head-to-body ratio, neck and body proportions. Look on every page: ' + String(plan.hero_look || 'as on the cover').replace(/\.?\s*$/, '.') + ' Where this description and the cover differ in the hair or the outfit\'s colours and design, the cover is right; what the hero wears here (that outfit, the mask on or off, or other clothes) follows the scene.',
    'Pose, gaze, expression and camera angle come from the scene, never copied from the photo. Natural teeth, hands with five fingers, arms, legs, neck and shoulders; no oversized head, stretched neck, distorted or duplicated limbs.',
    plan.companions.length ? 'Recurring companions: ' + plan.companions.map((c) => c.name + ' (' + c.look + ')').join('; ') + '.' : null,
    'Only the hero and the companions above may appear. No family member (parent, grandparent, sibling or other relative) in any form: not in the background, as a silhouette, reflection, framed photo or stand-in character.',
    'Keep text and faces at least 6% away from every outer edge (trim). Flat, straight, full-bleed artwork through every edge: no photographed book, page curve, fold, gutter shadow, perspective, 3D thickness, tabletop, borders, frames or solid filler blocks.',
    '',
    'This image: the ' + (unit.kind === 'spread' ? 'double-page spread' : unit.kind === 'back' ? 'back cover' : 'single page') + ' (' + unitLabel(unit) + ').' + (hasPrevious ? ' Reference image 4 is the previous page of this book: keep the hero, companions, clothing and props consistent with it.' : '')
  ];
  if (unit.kind === 'spread') {
    lines.push('Layout: one continuous scene across both pages. The fold runs down the vertical centre line: keep every face, hand and letter well clear of it. Place the text and the action on the sides the sample spread uses (normally the story text on the LEFT page and the main action on the RIGHT page), with the sample\'s relative text size, spacing and breathing room. Characters never overlap the text. No seam, crease or line down the middle.');
  }
  if (unit.kind === 'back') {
    lines.push('Layout: a calm back cover matching the front cover\'s identity, colours and theme. No text, title, logo, barcode, ISBN or price; keep the lower right corner plain.');
  }
  if (kept < 1) lines.push('The top and bottom ' + Math.round(((1 - kept) / 2) * 100) + '% of the image will be cut off: keep all text, faces and key action inside the middle band.');
  lines.push('Scene: ' + shown.scene);
  if (shown.text) {
    lines.push('Letter this text into the artwork exactly as written, in ' + lang + ', every letter and accent correct, nothing added, nothing left out, in clear readable children\'s-book lettering with good contrast, matching the sample\'s typography and placement; the paragraph appears once only:');
    lines.push('"""\n' + shown.text + '\n"""');
  } else {
    lines.push('No words or letters anywhere in the picture.');
  }
  return lines.filter((l) => l !== null).join('\n');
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
  if (out.usage) console.log('[book] ' + unit.id + ' tokens ' + JSON.stringify(out.usage));
  return { jpeg: await cutToUnit(raw, unit), cost: out.cost == null ? costOf(out.usage) : out.cost };
}

// Redraws a unit from its current version with a reviewer's correction:
// the unit's own prompt, plus the current image as the last reference and
// the note as the only change. Resolves { jpeg, cost }.
export async function fixUnit(item, plan, unit, shown, currentUrl, note, { edit = editWithOpenAI } = {}) {
  const s = settings();
  const refs = [
    { url: item.assets.front_cover, label: 'cover' },
    { url: item.assets.child_photo, label: 'photo' },
    { url: item.assets.interior_reference, label: 'interior sample' }
  ].filter((r) => r.url);
  refs.push({ url: currentUrl, label: 'current version' });
  const prompt = artPrompt(item, plan, unit, shown) + '\n\n' + fixPrompt(refs.length, note);
  const out = await edit(refs, prompt, { model: s.model, quality: s.quality, size: sizeOf(unit), timeoutMs: IMAGE_TIMEOUT_MS });
  const raw = Buffer.from(String(out.url).replace(/^data:[^,]+,/, ''), 'base64');
  return { jpeg: await cutToUnit(raw, unit), cost: out.cost == null ? costOf(out.usage) : out.cost };
}

// The correction part of a redraw prompt; the note is quoted as data.
export function fixPrompt(refNumber, note) {
  return [
    'Correction: reference image ' + refNumber + ' is the current version of this exact image. Redraw it keeping its composition, characters, colours, lettering and layout, and change only what this note from the book\'s reviewer asks:',
    '"""\n' + String(note || '').trim() + '\n"""',
    'Everything above still applies, including the exact wording of the lettering.'
  ].join('\n');
}

const CHECK_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'page_check',
    strict: true,
    schema: {
      type: 'object', additionalProperties: false, required: ['text_matches', 'read_text', 'artwork_ok', 'problems'],
      properties: { text_matches: { type: 'boolean' }, read_text: { type: 'string' }, artwork_ok: { type: 'boolean' }, problems: { type: 'string' } }
    }
  }
};

// Inspects a drawn unit against the page's words and the artwork rules:
// { ok, problems }. A page meant to have no words passes only with none.
export async function checkPage(jpeg, expected, { language = 'English', childName = '', fetchImpl = fetch, model = process.env.BOOK_CHECK_MODEL || DEFAULT_CHECK_MODEL } = {}) {
  const ask = [
    'This is artwork for a printed children\'s book in ' + language + '. Inspect it like a print quality checker.',
    expected
      ? 'Wording: the lettering must read exactly:\n"""\n' + expected + '\n"""\nTranscribe the lettering you see into read_text. text_matches is true only if it matches word for word (spelling, accents, the name "' + childName + '", no missing, extra or repeated words). Ignore line breaks and quote-mark style. It is false too if any letter is cut off, unreadable, overlapped by a character, or crosses the vertical centre line of a double page.'
      : 'Wording: the artwork must contain no added lettering (title, caption, words, logo text, barcode). Numbers, crests or short marks that are part of the scene, such as a jersey number, a team badge or a sign far in the background, are fine. text_matches is true unless there is added lettering.',
    'Artwork: artwork_ok is false if you see any of: an adult or second child who looks like a family member (parent, grandparent, sibling), including a silhouette, reflection or framed photo; malformed hands or fingers, extra or missing limbs, an oversized head or stretched neck, broken teeth or eyes; a photographed or 3D book effect (page curve, fold, crease or seam down the middle, gutter shadow, perspective, tabletop); borders, frames, unexplained solid blocks or strips; a face cut off at an edge.',
    'problems: a short list of what is wrong, or an empty string.'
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
  if (!res.ok) throw await refusal(res, 'check-openai');
  const json = await res.json();
  const answer = JSON.parse(String(json.choices[0].message.content || '{}'));
  const ok = answer.text_matches === true && answer.artwork_ok === true;
  const problems = String(answer.problems || '').trim() || (answer.text_matches ? '' : 'reads: ' + answer.read_text);
  return { ok, problems: problems.slice(0, 300) };
}
