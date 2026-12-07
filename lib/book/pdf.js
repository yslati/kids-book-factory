// The print PDF in Gelato's photo-book layout (lib/book/spec.js, checked
// against Gelato's 200x200 hardcover and softcover templates): cover spread,
// blank endpaper, the 32 story pages, blank endpaper. Artwork is scaled to the
// print resolution. The cover art fills each panel's visible face (a
// softcover's content area, a hardcover board out to its edge); a softcover's
// bleed is mirrored, a hardcover's hinge and turn-in are painted around the
// art by the image model, so nothing is repeated and every join sits on a fold.

import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { BLEED_MM, TRIM_MM, px, pt, units } from './spec.js';

// The resolution print needs; artwork below it is scaled up and prints soft.
export const MIN_DPI = 300;

// The artwork's own resolution when it covers wMm x hMm: its pixels per inch
// before any upscaling (the PDF itself always holds DPI-sized images).
export async function effectiveDpi(buffer, wMm, hMm) {
  const { width, height } = await sharp(buffer).metadata();
  return Math.round(Math.min(width / (wMm / 25.4), height / (hMm / 25.4)));
}

const JPEG = { quality: 90, chromaSubsampling: '4:4:4' };

const fill = (buffer, w, h) => sharp(buffer).resize(w, h, { fit: 'cover', position: 'centre', kernel: 'lanczos3' });

// Past this much space around the artwork (a hardcover's hinge and board
// turn-in) the panel is painted by `extend`; a softcover's 3 mm bleed is mirrored.
const PAINT_MM = 6;

// A hardcover panel's visible face: the content box grown to the board edge
// (layout.edge) on its three outer sides, so the real artwork covers all of
// the board and any painted surround starts on a fold.
function face(content, edge, spineSide) {
  if (!edge) return content;
  const left = spineSide === 'right' ? edge.left : content.left;
  const right = spineSide === 'left' ? edge.left + edge.width : content.left + content.width;
  return { left, top: edge.top, width: right - left, height: edge.height };
}

// The art fitted to w x h with its edges fading out over `feather` px, to lay
// the full-resolution artwork over a painted panel without a seam.
async function feathered(fitted, w, h, feather) {
  const solid = Buffer.alloc(w * h);
  for (let y = feather; y < h - feather; y++) solid.fill(255, y * w + feather, y * w + w - feather);
  const mask = await sharp(solid, { raw: { width: w, height: h, channels: 1 } }).blur(feather / 2).raw().toBuffer();
  return sharp(fitted).removeAlpha().joinChannel(mask, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
}

// A cover panel: the art fitted to the content box; the space around it
// mirrored, or painted by extend(buffer, box, panel) when it is wide.
async function panel(buffer, content, panelBox, extend) {
  const w = px(content.width);
  const h = px(content.height);
  const fitted = await fill(buffer, w, h).toBuffer();
  const box = { left: content.left - panelBox.left, top: content.top, width: content.width, height: content.height };
  const around = Math.max(box.left, box.top, panelBox.width - box.left - box.width, panelBox.height - box.top - box.height);
  if (extend && around > PAINT_MM) {
    const painted = await extend(buffer, box, { width: panelBox.width, height: panelBox.height });
    const base = await sharp(painted).resize(px(panelBox.width), px(panelBox.height), { fit: 'fill', kernel: 'lanczos3' }).toBuffer();
    const top = await feathered(fitted, w, h, px(0.5));
    return sharp(base).composite([{ input: top, left: px(box.left), top: px(box.top) }]).toBuffer();
  }
  const ext = {
    left: Math.max(0, px(content.left - panelBox.left)),
    right: Math.max(0, px(panelBox.left + panelBox.width - content.left - content.width)),
    top: Math.max(0, px(content.top)),
    bottom: Math.max(0, px(panelBox.height - content.top - content.height))
  };
  const out = await sharp(fitted).extend({ ...ext, extendWith: 'mirror' }).toBuffer();
  return sharp(out).resize(px(panelBox.width), px(panelBox.height), { fit: 'fill' }).toBuffer();
}

// The colour along the front cover's spine-side edge, for the spine.
async function edgeColour(buffer) {
  const { width, height } = await sharp(buffer).metadata();
  const strip = await sharp(buffer).extract({ left: 0, top: 0, width: Math.max(1, Math.round(width * 0.02)), height }).stats();
  const [r, g, b] = strip.channels.map((c) => Math.round(c.mean));
  return { r, g, b };
}

// The cover spread as a JPEG, in layout's mm (lib/book/spec.js coverLayout).
// extend paints wide panel surrounds (see panel).
export async function coverSpread(front, back, layout, { extend } = {}) {
  const W = px(layout.width);
  const H = px(layout.height);
  const spineLeft = layout.spine.left;
  const spineRight = layout.spine.left + layout.spine.width;
  const backPanel = { left: 0, width: spineLeft, height: layout.height };
  const frontPanel = { left: spineRight, width: layout.width - spineRight, height: layout.height };
  const [backImg, frontImg, colour] = await Promise.all([
    panel(back, face(layout.back, layout.edge, 'right'), backPanel, extend),
    panel(front, face(layout.front, layout.edge, 'left'), frontPanel, extend),
    edgeColour(front)
  ]);
  return sharp({ create: { width: W, height: H, channels: 3, background: colour } })
    .composite([
      { input: backImg, left: 0, top: 0 },
      { input: frontImg, left: px(spineRight), top: 0 }
    ])
    .jpeg(JPEG)
    .toBuffer();
}

// The inner pages, in order, as JPEG buffers of trim + 2 bleeds square. A
// facing pair is laid across 2 trims + 2 outer bleeds and split so the
// trimmed halves meet at the fold, each half carrying a bleed's worth past it.
export async function innerPages(art, trim = TRIM_MM) {
  const side = px(trim + 2 * BLEED_MM);
  const pages = [];
  for (const unit of units()) {
    if (unit.kind === 'back') continue;
    const buffer = art[unit.id];
    if (!buffer) throw new Error('pdf-missing-art ' + unit.id);
    if (unit.kind === 'page') {
      pages.push(await fill(buffer, side, side).jpeg(JPEG).toBuffer());
      continue;
    }
    const wide = await fill(buffer, px(2 * trim + 2 * BLEED_MM), side).toBuffer();
    const meta = await sharp(wide).metadata();
    const rightStart = meta.width - side;
    pages.push(await sharp(wide).extract({ left: 0, top: 0, width: side, height: side }).jpeg(JPEG).toBuffer());
    pages.push(await sharp(wide).extract({ left: rightStart, top: 0, width: side, height: side }).jpeg(JPEG).toBuffer());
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

// The whole print PDF. art: { [unitId]: jpeg } for every unit, front: the
// approved cover, layout: the product's cover layout, trim: its page side in
// mm. Resolves { pdf, pages, cover }.
export async function bookPdf({ front, art, layout, trim = TRIM_MM, title = '', extend }) {
  const side = trim + 2 * BLEED_MM;
  const [cover, inner, dpi] = await Promise.all([coverSpread(front, art.back, layout, { extend }), innerPages(art, trim), artDpi({ front, art, layout, trim })]);
  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: title, Producer: 'BookToKids' } });
  const page = (w, h, image) => {
    doc.addPage({ size: [pt(w), pt(h)], margin: 0 });
    if (image) doc.image(image, 0, 0, { width: pt(w), height: pt(h) });
  };
  page(layout.width, layout.height, cover);
  page(side, side, null);
  for (const p of inner) page(side, side, p);
  page(side, side, null);
  return { pdf: await toBuffer(doc), pages: 3 + inner.length, cover, dpi };
}

// Each artwork's effective resolution at its printed size: { front, [unitId] }.
export async function artDpi({ front, art, layout, trim = TRIM_MM }) {
  const side = trim + 2 * BLEED_MM;
  const frontFace = face(layout.front, layout.edge, 'left');
  const backFace = face(layout.back, layout.edge, 'right');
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
