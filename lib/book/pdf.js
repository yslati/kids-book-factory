// The print PDF in Gelato's photo-book layout (lib/book/spec.js, checked
// against Gelato's 200x200 hardcover and softcover templates): cover spread,
// blank endpaper, the 32 story pages, blank endpaper, exported as PDF/X-4 in
// plain points. Artwork keeps its own resolution (never scaled down). The
// cover art fills each cover's visible face (a softcover's content area, a
// hardcover board out to its edge) and fades into
// one painted wrap (lib/book/cover.js paintWrap) that carries both covers'
// scenes across the bleed, turn-in, hinges and spine, with no strip or seam.

import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BLEED_MM, DPI, TRIM_MM, px, pt, units } from './spec.js';
import { LOGO, logoBadge } from '../cover-image.js';

// The resolution print needs; artwork below it is scaled up and prints soft.
export const MIN_DPI = 300;

// The artwork's own resolution when it covers wMm x hMm: its pixels per inch
// as it goes into the PDF.
export async function effectiveDpi(buffer, wMm, hMm) {
  const { width, height } = await sharp(buffer).metadata();
  return Math.round(Math.min(width / (wMm / 25.4), height / (hMm / 25.4)));
}

const JPEG = { quality: 95, chromaSubsampling: '4:4:4' };

const fill = (buffer, w, h) => sharp(buffer).resize(w, h, { fit: 'cover', position: 'centre', kernel: 'lanczos3' });

// A hardcover panel's visible face: the content box grown to the board edge
// (layout.edge) on its three outer sides, so the real artwork covers all of
// the board and any painted surround starts on a fold.
function face(content, edge, spineSide) {
  if (!edge) return content;
  const left = spineSide === 'right' ? edge.left : content.left;
  const right = spineSide === 'left' ? edge.left + edge.width : content.left + content.width;
  return { left, top: edge.top, width: right - left, height: edge.height };
}

// How far the cover artwork fades into the painted wrap at its edges.
const FEATHER_MM = 3;
// Over how far the wrap's colour is pulled toward each cover's next to it.
const MATCH_MM = 15;

// The wrap (raw, W x H x 3) recoloured so that next to each cover it has that
// cover's colours, fading back to its own over MATCH_MM: the image model's
// background never quite matches the artwork's brightness and tint, which
// shows as an edge where the artwork fades into it. Worked out at 1 px per mm
// and blurred, so only colour moves, never detail. pieces: [{ fitted, box }].
async function matchWrap(base, W, H, layout, pieces) {
  const gw = Math.round(layout.width);
  const gh = Math.round(layout.height);
  const wrapSmall = await sharp(base, { raw: { width: W, height: H, channels: 3 } }).resize(gw, gh, { fit: 'fill' }).raw().toBuffer();
  const faces = await Promise.all(pieces.map(async ({ fitted, box }) => {
    const x0 = Math.round(box.left);
    const y0 = Math.round(box.top);
    const w = Math.round(box.width);
    const h = Math.round(box.height);
    const art = await sharp(fitted).resize(w, h, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const diff = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < 3; c++) {
          const v = art[(y * w + x) * 3 + c] - wrapSmall[((y0 + y) * gw + x0 + x) * 3 + c];
          diff[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, Math.round(v / 2 + 128)));
        }
      }
    }
    const blurred = await sharp(diff, { raw: { width: w, height: h, channels: 3 } }).blur(4).raw().toBuffer();
    return { x0, y0, w, h, d: blurred };
  }));
  const corr = Buffer.alloc(gw * gh * 3);
  const inset = 4;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let sw = 0;
      let top = 0;
      const sum = [0, 0, 0];
      for (const f of faces) {
        const dx = Math.max(f.x0 - x, 0, x - (f.x0 + f.w - 1));
        const dy = Math.max(f.y0 - y, 0, y - (f.y0 + f.h - 1));
        const wt = Math.exp(-Math.hypot(dx, dy) / MATCH_MM);
        const sx = Math.min(Math.max(x - f.x0, inset), f.w - 1 - inset);
        const sy = Math.min(Math.max(y - f.y0, inset), f.h - 1 - inset);
        const i = (sy * f.w + sx) * 3;
        for (let c = 0; c < 3; c++) sum[c] += wt * wt * (f.d[i + c] - 128) * 2;
        sw += wt * wt;
        top = Math.max(top, wt);
      }
      for (let c = 0; c < 3; c++) corr[(y * gw + x) * 3 + c] = Math.max(0, Math.min(255, Math.round(((sum[c] / sw) * top) / 2 + 128)));
    }
  }
  const big = await sharp(corr, { raw: { width: gw, height: gh, channels: 3 } }).resize(W, H, { fit: 'fill' }).raw().toBuffer();
  const out = Buffer.alloc(base.length);
  for (let i = 0; i < base.length; i++) out[i] = Math.max(0, Math.min(255, base[i] + (big[i] - 128) * 2));
  return out;
}

// Where the back and front artwork sit on the cover (mm).
export function coverFaces(layout) {
  return { back: face(layout.back, layout.edge, 'right'), front: face(layout.front, layout.edge, 'left') };
}

// The art fitted to w x h with its edges fading out over `feather` px, to lay
// the full-resolution artwork over a painted wrap without a seam.
async function feathered(fitted, w, h, feather) {
  const solid = Buffer.alloc(w * h);
  for (let y = feather; y < h - feather; y++) solid.fill(255, y * w + feather, y * w + w - feather);
  const mask = await sharp(solid, { raw: { width: w, height: h, channels: 1 } }).blur(feather / 2).extractChannel(0).raw().toBuffer();
  // removeAlpha runs last in a sharp pipeline, so it gets its own pass.
  const flat = await sharp(fitted).removeAlpha().toBuffer();
  return sharp(flat).joinChannel(mask, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
}

// A cover panel without a painted wrap: the art fitted to the content box,
// mirrored out to the panel.
async function panel(buffer, content, panelBox, P) {
  const w = P(content.width);
  const h = P(content.height);
  const fitted = await fill(buffer, w, h).toBuffer();
  const ext = {
    left: Math.max(0, P(content.left - panelBox.left)),
    right: Math.max(0, P(panelBox.left + panelBox.width - content.left - content.width)),
    top: Math.max(0, P(content.top)),
    bottom: Math.max(0, P(panelBox.height - content.top - content.height))
  };
  const out = await sharp(fitted).extend({ ...ext, extendWith: 'mirror' }).toBuffer();
  return sharp(out).resize(P(panelBox.width), P(panelBox.height), { fit: 'fill' }).toBuffer();
}

// The colour along the front cover's spine-side edge, for the spine.
async function edgeColour(buffer) {
  const { width, height } = await sharp(buffer).metadata();
  const strip = await sharp(buffer).extract({ left: 0, top: 0, width: Math.max(1, Math.round(width * 0.02)), height }).stats();
  const [r, g, b] = strip.channels.map((c) => Math.round(c.mean));
  return { r, g, b };
}

// The brand logo at the bottom centre of the back cover's content area, sized
// and spaced like the front cover's, as a composite layer.
async function backLogo(layout, P) {
  const box = layout.back;
  const { badge, w, h } = await logoBadge(sharp, P(box.width));
  return {
    input: badge,
    left: Math.round(P(box.left + box.width / 2) - w / 2),
    top: P(box.top + box.height - box.height * LOGO.bottom) - h
  };
}

// The cover spread as a JPEG, in layout's mm (lib/book/spec.js coverLayout).
// With wrap (lib/book/cover.js paintWrap, any size) the artwork is laid over
// the painted wrap; without it each panel is mirrored and the spine filled
// with the front's edge colour.
export async function coverSpread(front, back, layout, { wrap, dpi = DPI } = {}) {
  const P = (mm) => px(mm, dpi);
  const W = P(layout.width);
  const H = P(layout.height);
  if (wrap) {
    const faces = coverFaces(layout);
    const pieces = await Promise.all([[back, faces.back], [front, faces.front]].map(async ([buffer, box]) => ({
      box, fitted: await fill(buffer, P(box.width), P(box.height)).toBuffer()
    })));
    const painted = await sharp(wrap).resize(W, H, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();
    const base = await matchWrap(painted, W, H, layout, pieces);
    const tops = await Promise.all(pieces.map(async ({ fitted, box }) => ({
      input: await feathered(fitted, P(box.width), P(box.height), P(FEATHER_MM)), left: P(box.left), top: P(box.top)
    })));
    return sharp(base, { raw: { width: W, height: H, channels: 3 } }).composite([...tops, await backLogo(layout, P)]).jpeg(JPEG).toBuffer();
  }
  const spineLeft = layout.spine.left;
  const spineRight = layout.spine.left + layout.spine.width;
  const backPanel = { left: 0, width: spineLeft, height: layout.height };
  const frontPanel = { left: spineRight, width: layout.width - spineRight, height: layout.height };
  const [backImg, frontImg, colour] = await Promise.all([
    panel(back, layout.back, backPanel, P),
    panel(front, layout.front, frontPanel, P),
    edgeColour(front)
  ]);
  return sharp({ create: { width: W, height: H, channels: 3, background: colour } })
    .composite([
      { input: backImg, left: 0, top: 0 },
      { input: frontImg, left: P(spineRight), top: 0 },
      await backLogo(layout, P)
    ])
    .jpeg(JPEG)
    .toBuffer();
}

// The inner pages, in order, as JPEGs of trim + 2 bleeds square at the
// artwork's own resolution: a square RGB JPEG goes in untouched, anything else
// is only cropped to shape (never scaled) and encoded once. A facing pair is
// cut to 2 trims + 2 outer bleeds and split so the trimmed halves meet at the
// fold, each half carrying a bleed's worth past it.
export async function innerPages(art, trim = TRIM_MM) {
  const side = trim + 2 * BLEED_MM;
  const wide = 2 * trim + 2 * BLEED_MM;
  const pages = [];
  for (const unit of units()) {
    if (unit.kind === 'back') continue;
    let buffer = art[unit.id];
    if (!buffer) throw new Error('pdf-missing-art ' + unit.id);
    let m = await sharp(buffer).metadata();
    if (m.orientation > 1) {
      buffer = await sharp(buffer).rotate().toBuffer();
      m = await sharp(buffer).metadata();
    }
    const cut = (left, top, size) => sharp(buffer).extract({ left, top, width: size, height: size }).toColourspace('srgb').jpeg(JPEG).toBuffer();
    if (unit.kind === 'page') {
      const s = Math.min(m.width, m.height);
      if (m.format === 'jpeg' && m.width === m.height && m.channels === 3) pages.push(buffer);
      else pages.push(await cut(Math.floor((m.width - s) / 2), Math.floor((m.height - s) / 2), s));
      continue;
    }
    const h = Math.min(m.height, Math.floor((m.width * side) / wide));
    const w = Math.min(m.width, Math.round((h * wide) / side));
    const x0 = Math.floor((m.width - w) / 2);
    const y0 = Math.floor((m.height - h) / 2);
    pages.push(await cut(x0, y0, h), await cut(x0 + w - h, y0, h));
  }
  return pages;
}

function toBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

// The press condition every PDF declares (PDF/X-4 output intent): FOGRA39,
// coated paper, from the ICC registry; free to embed and share.
const OUTPUT_PROFILE = new URL('../../assets/Coated_Fogra39L_VIGC_300.icc', import.meta.url);
const OUTPUT_INTENT = { id: 'FOGRA39', condition: 'Coated FOGRA39 (ISO 12647-2:2004)', info: 'Coated_Fogra39L_VIGC_300' };
let outputProfile = null;

// sRGB as an ICC profile: the artwork's colour space, tagged on every image
// because PDF/X-4 allows no device-dependent RGB.
async function srgbProfile() {
  const tagged = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#fff' } }).withIccProfile('srgb').jpeg().toBuffer();
  return (await sharp(tagged).metadata()).icc;
}

const xml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NOT_TRAPPED = {};

// Turns a pdfkit document into PDF/X-4: version 1.6, the X-4 Info keys and
// matching XMP, and the FOGRA39 output intent. Resolves the ICCBased sRGB
// colour space for its images.
function pdfX4(doc, { title, now, srgb }) {
  const ref = doc.ref.bind(doc);
  // pdfkit turns every Info value into a string; Trapped must be the name /False.
  doc.ref = (data) => ref(data === NOT_TRAPPED ? 'False' : data);
  Object.assign(doc.info, { Title: title, Producer: 'BookToKids', Creator: 'BookToKids', CreationDate: now, ModDate: now, GTS_PDFXVersion: 'PDF/X-4', Trapped: NOT_TRAPPED });

  outputProfile = outputProfile || readFileSync(OUTPUT_PROFILE);
  const dest = ref({ N: 4 });
  dest.end(outputProfile);
  const intent = ref({
    Type: 'OutputIntent', S: 'GTS_PDFX',
    OutputConditionIdentifier: new String(OUTPUT_INTENT.id), OutputCondition: new String(OUTPUT_INTENT.condition),
    RegistryName: new String('http://www.color.org'), Info: new String(OUTPUT_INTENT.info), DestOutputProfile: dest
  });
  intent.end();
  doc._root.data.OutputIntents = [intent];

  const at = now.toISOString().split('.')[0] + 'Z';
  const id = 'uuid:' + randomUUID();
  const meta = ref({ Type: 'Metadata', Subtype: 'XML' });
  meta.compress = false;
  meta.end(Buffer.from([
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/">',
    '<dc:format>application/pdf</dc:format>',
    '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">' + xml(title) + '</rdf:li></rdf:Alt></dc:title>',
    '<xmp:CreateDate>' + at + '</xmp:CreateDate><xmp:ModifyDate>' + at + '</xmp:ModifyDate><xmp:MetadataDate>' + at + '</xmp:MetadataDate>',
    '<xmp:CreatorTool>BookToKids</xmp:CreatorTool>',
    '<xmpMM:DocumentID>' + id + '</xmpMM:DocumentID><xmpMM:InstanceID>' + id + '</xmpMM:InstanceID><xmpMM:VersionID>1</xmpMM:VersionID><xmpMM:RenditionClass>default</xmpMM:RenditionClass>',
    '<pdf:Producer>BookToKids</pdf:Producer><pdf:Trapped>False</pdf:Trapped>',
    '<pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion>',
    '</rdf:Description></rdf:RDF></x:xmpmeta>',
    '<?xpacket end="w"?>'
  ].join('\n'), 'utf8'));
  doc._root.data.Metadata = meta;

  const rgb = ref({ N: 3, Alternate: 'DeviceRGB' });
  rgb.end(srgb);
  return ['ICCBased', rgb];
}

const boxOf = (text, name) => {
  const m = text.match(new RegExp('/' + name + ' \\[([^\\]]*)\\]'));
  return m ? m[1].trim().split(/\s+/).map(Number) : null;
};
const within = (inner, outer) => inner[0] >= outer[0] - 0.01 && inner[1] >= outer[1] - 0.01 && inner[2] <= outer[2] + 0.01 && inner[3] <= outer[3] + 0.01;
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 0.01);

// Checks a finished PDF before it goes anywhere: PDF/X-4 markers and output
// intent, no /UserUnit, only ICC-tagged images, and on every page a MediaBox of
// the expected size in plain points with BleedBox and TrimBox inside it.
// expected: [{ w, h, trim }] in mm per page. Throws 'pdf-invalid: …'.
export function checkPdf(pdf, expected) {
  const text = pdf.toString('latin1');
  const fail = (why) => { throw new Error('pdf-invalid: ' + why); };
  if (!text.startsWith('%PDF-1.6')) fail('version');
  if (text.includes('/UserUnit')) fail('UserUnit');
  if (!text.includes('/GTS_PDFXVersion') || !text.includes('<pdfxid:GTS_PDFXVersion>PDF/X-4<')) fail('not marked PDF/X-4');
  if (!/\/S \/GTS_PDFX/.test(text) || !text.includes('/DestOutputProfile')) fail('no output intent');
  if (/\/ColorSpace \/Device(RGB|CMYK|Gray)/.test(text)) fail('device colour image');
  const pages = text.split('endobj').filter((o) => /\/Type \/Page\n/.test(o));
  if (pages.length !== expected.length) fail('pages ' + pages.length + ' of ' + expected.length);
  pages.forEach((o, i) => {
    const { w, h, trim } = expected[i];
    const media = boxOf(o, 'MediaBox');
    const bleed = boxOf(o, 'BleedBox');
    const trimBox = boxOf(o, 'TrimBox');
    if (!media || !bleed || !trimBox) fail('page ' + (i + 1) + ' boxes missing');
    if (!near(media, [0, 0, pt(w), pt(h)])) fail('page ' + (i + 1) + ' size ' + media.join(' '));
    if (!within(bleed, media) || !within(trimBox, bleed)) fail('page ' + (i + 1) + ' boxes nest');
    if (!near(trimBox, [pt(trim), pt(trim), pt(w - trim), pt(h - trim)])) fail('page ' + (i + 1) + ' trim ' + trimBox.join(' '));
  });
  return true;
}

// The whole print PDF as PDF/X-4 in plain points (no /UserUnit), checked by
// checkPdf. art: { [unitId]: jpeg } for every unit, front: the approved cover,
// layout: the product's cover layout, trim: its page side in mm. The cover is
// built at the higher of 300 DPI and its artwork's own resolution, so nothing
// is scaled down. Resolves { pdf, pages, cover, dpi }.
export async function bookPdf({ front, art, layout, trim = TRIM_MM, title = '', wrap, now = new Date() }) {
  const side = trim + 2 * BLEED_MM;
  const dpi = await artDpi({ front, art, layout, trim });
  const coverDpi = Math.max(DPI, dpi.front || 0, dpi.back || 0);
  const [cover, inner, srgb] = await Promise.all([coverSpread(front, art.back, layout, { wrap, dpi: coverDpi }), innerPages(art, trim), srgbProfile()]);
  // Loaded here so the functions that only import this file skip pdfkit's start-up cost.
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({ autoFirstPage: false, pdfVersion: '1.6' });
  const colorSpace = pdfX4(doc, { title, now, srgb });
  const expected = [];
  // A hardcover's cover sheet wraps the boards uncut; anything else is trimmed by the bleed.
  const page = (w, h, image, cut = BLEED_MM) => {
    doc.addPage({ size: [pt(w), pt(h)], margin: 0 });
    const d = doc.page.dictionary.data;
    delete d.UserUnit;
    d.BleedBox = [0, 0, pt(w), pt(h)];
    d.TrimBox = [pt(cut), pt(cut), pt(w - cut), pt(h - cut)];
    expected.push({ w, h, trim: cut });
    if (!image) return;
    const img = doc.openImage(image);
    img.colorSpace = colorSpace;
    doc.image(img, 0, 0, { width: pt(w), height: pt(h) });
  };
  page(layout.width, layout.height, cover, layout.edge ? 0 : BLEED_MM);
  page(side, side, null);
  for (const p of inner) page(side, side, p);
  page(side, side, null);
  const pdf = await toBuffer(doc);
  checkPdf(pdf, expected);
  return { pdf, pages: 3 + inner.length, cover, dpi };
}

// Each artwork's effective resolution at its printed size: { front, [unitId] }.
export async function artDpi({ front, art, layout, trim = TRIM_MM }) {
  const side = trim + 2 * BLEED_MM;
  const { front: frontFace, back: backFace } = coverFaces(layout);
  const dpi = { front: await effectiveDpi(front, frontFace.width, frontFace.height) };
  for (const unit of units()) {
    if (!art[unit.id]) continue;
    if (unit.kind === 'back') dpi.back = await effectiveDpi(art.back, backFace.width, backFace.height);
    else if (unit.kind === 'page') dpi[unit.id] = await effectiveDpi(art[unit.id], side, side);
    else dpi[unit.id] = await effectiveDpi(art[unit.id], 2 * trim + 2 * BLEED_MM, side);
  }
  return dpi;
}

// Every unit as a small tile on one image, for a quick look in Discord.
export async function contactSheet(front, art) {
  const tiles = [{ id: 'front', buffer: front }, ...units().map((u) => ({ id: u.id, buffer: art[u.id] }))].filter((t) => t.buffer);
  const H = 180;
  const W = 360;
  const cols = 4;
  const rows = Math.ceil(tiles.length / cols);
  const composite = await Promise.all(tiles.map(async (t, i) => ({
    input: await sharp(t.buffer).resize(W - 8, H - 8, { fit: 'contain', background: '#ffffff' }).toBuffer(),
    left: (i % cols) * W + 4,
    top: Math.floor(i / cols) * H + 4
  })));
  return sharp({ create: { width: cols * W, height: rows * H, channels: 3, background: '#e9e4da' } })
    .composite(composite)
    .jpeg({ quality: 80 })
    .toBuffer();
}
