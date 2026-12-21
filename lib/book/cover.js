// The front cover made ready for print. The parent's preview cover carries a
// photographed-book effect on its left edge (a shiny strip and a groove, about
// 4% of the width) that must not be printed. That strip is found, cut away and
// redrawn by the image model as a continuation of the artwork; only the
// redrawn strip is blended back, so the child, title, logo and the rest of the
// design stay the original pixels. The real spine and hinge come later from
// Gelato's template (lib/book/pdf.js).

import sharp from 'sharp';
import { DEFAULT_OPENAI_MODEL, editWithOpenAI, nearestSize } from '../openai.js';

// Only the leftmost share of the width is searched for the fold.
const SEARCH_SHARE = 0.08;
// A step in a column's mean brightness at least this large marks the fold's edges.
const EDGE_STEP = 40;
// Columns redrawn past the fold's last edge, and columns blended after them.
const MARGIN_PX = 5;
const FEATHER_PX = 12;

// The mean brightness of each of the first columns of the image.
async function columnMeans(buffer, count) {
  const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const means = [];
  for (let x = 0; x < count; x++) {
    let sum = 0;
    for (let y = 0; y < info.height; y++) {
      const i = (y * info.width + x) * info.channels;
      sum += data[i] + data[i + 1] + data[i + 2];
    }
    means.push(sum / 3 / info.height);
  }
  return means;
}

// Columns to redraw on the left edge: to the first column after the last sharp
// brightness step in the search band, plus a margin; 0 when there is no fold.
export async function foldWidth(buffer) {
  const { width } = await sharp(buffer).metadata();
  const band = Math.max(4, Math.round(width * SEARCH_SHARE));
  const means = await columnMeans(buffer, band);
  let last = -1;
  for (let x = 0; x < band - 1; x++) {
    if (Math.abs(means[x + 1] - means[x]) >= EDGE_STEP) last = x + 1;
  }
  return last < 0 ? 0 : Math.min(band, last + MARGIN_PX);
}

const PROMPT = 'Image 1 is a flat book cover illustration whose left edge strip is transparent. Fill only the transparent strip by continuing the surrounding artwork naturally to the left edge: the background, sky, buildings and scene simply carry on. Flat print artwork: no book edge, spine, fold, groove, highlight, shadow, border, frame or solid strip. Keep everything else exactly as it is.';

// The print-ready front cover: resolves { jpeg, foldPx, cost }. Without a
// fold the cover is returned as it is (re-encoded).
export async function printCover(buffer, { edit = editWithOpenAI } = {}) {
  const { width, height } = await sharp(buffer).metadata();
  const foldPx = await foldWidth(buffer);
  if (!foldPx) return { jpeg: await sharp(buffer).jpeg({ quality: 95 }).toBuffer(), foldPx: 0, cost: 0 };

  const rgba = await sharp(buffer).ensureAlpha().raw().toBuffer();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < foldPx; x++) rgba[(y * width + x) * 4 + 3] = 0;
  }
  const holed = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
  const url = 'data:image/png;base64,' + holed.toString('base64');
  const out = await edit([{ url, label: 'cover' }], PROMPT, {
    model: process.env.BOOK_IMAGE_MODEL || DEFAULT_OPENAI_MODEL,
    quality: process.env.BOOK_IMAGE_QUALITY || 'medium',
    size: nearestSize(width / height),
    mask: url,
    format: 'png',
    timeoutMs: 200000
  });
  const drawn = await sharp(Buffer.from(String(out.url).replace(/^data:[^,]+,/, ''), 'base64'))
    .resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const merged = await sharp(buffer).removeAlpha().raw().toBuffer();
  const reach = Math.min(width, foldPx + FEATHER_PX);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < reach; x++) {
      const t = x < foldPx ? 1 : 1 - (x - foldPx + 1) / (FEATHER_PX + 1);
      for (let c = 0; c < 3; c++) {
        const i = (y * width + x) * 3 + c;
        merged[i] = Math.round(drawn[i] * t + merged[i] * (1 - t));
      }
    }
  }
  const jpeg = await sharp(merged, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  return { jpeg, foldPx, cost: Number(out.cost) || 0 };
}

const WRAP_PROMPT = 'Image 1 is a book\'s whole wraparound cover laid flat: the back cover on the left, the front cover on the right, a transparent gap between them where the spine goes, and a transparent border around both. Fill every transparent area so the whole wrap is one continuous illustration: carry each cover\'s sky, background, scenery, colours, textures and lighting outward, and blend the back cover\'s scene smoothly into the front cover\'s across the gap, so the spine is a natural part of the same scene. No solid band, stripe, vertical line, seam, fold, crease, shadow, book edge, frame or separator anywhere. No new title, text, letters, logo, person or character in the filled areas. Keep both covers exactly as they are.';

const step16 = (n) => Math.max(16, Math.round(n / 16) * 16);

// The background of the whole cover wrap (bleed, board turn-in, hinges and
// spine) painted by the image model around the back and front artwork, so the
// wrap reads as one continuous picture with no strip or seam between the
// covers. size: { width, height } of the cover and the backFace and frontFace
// boxes where each artwork sits, in mm. The model's redrawn copy of each cover
// is aligned to that cover, and the two alignments are crossed over the spine.
// Resolves { image, raw, cost }: a JPEG of the wrap at the model's size, the
// artwork to be laid back over it at print resolution. note: a reviewer's
// change for the painted areas.
export async function paintWrap(back, front, size, { edit = editWithOpenAI, note = '' } = {}) {
  const W = step16(2048);
  const H = step16((W * size.height) / size.width);
  const sx = W / size.width;
  const sy = H / size.height;
  const place = async (buffer, box) => ({
    at: { left: Math.round(box.left * sx), top: Math.round(box.top * sy) },
    fitted: await sharp(buffer).resize(Math.round(box.width * sx), Math.round(box.height * sy), { fit: 'cover', position: 'centre' }).png().toBuffer()
  });
  const [b, f] = await Promise.all([place(back, size.backFace), place(front, size.frontFace)]);
  const canvas = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: b.fitted, ...b.at }, { input: f.fitted, ...f.at }]).png().toBuffer();
  const url = 'data:image/png;base64,' + canvas.toString('base64');
  const prompt = note ? WRAP_PROMPT + '\nA reviewer asked for this change to the painted areas: ' + note : WRAP_PROMPT;
  const out = await edit([{ url, label: 'cover wrap' }], prompt, {
    model: process.env.BOOK_IMAGE_MODEL || DEFAULT_OPENAI_MODEL,
    quality: process.env.BOOK_IMAGE_QUALITY || 'medium',
    size: W + 'x' + H,
    mask: url,
    format: 'png',
    timeoutMs: 240000
  });
  const raw = Buffer.from(String(out.url).replace(/^data:[^,]+,/, ''), 'base64');
  const drawn = await sharp(raw).resize(W, H, { fit: 'fill' }).removeAlpha().png().toBuffer();
  const [toBack, toFront] = await Promise.all([alignTo(drawn, b.fitted, b.at, W, H), alignTo(drawn, f.fitted, f.at, W, H)]);
  const x0 = Math.round((size.backFace.left + size.backFace.width) * sx);
  const x1 = Math.max(x0 + 1, f.at.left);
  const ramp = Buffer.alloc(W * H);
  for (let x = 0; x < W; x++) {
    const v = x <= x0 ? 0 : x >= x1 ? 255 : Math.round((255 * (x - x0)) / (x1 - x0));
    for (let y = 0; y < H; y++) ramp[y * W + x] = v;
  }
  const flat = await sharp(toFront).removeAlpha().toBuffer();
  const right = await sharp(flat).joinChannel(ramp, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
  const image = await sharp(toBack).composite([{ input: right }]).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  return { image, raw, cost: Number(out.cost) || 0 };
}

const gray = async (buffer, width, height) => {
  const data = await sharp(buffer).resize(width, height, { fit: 'fill' }).greyscale().raw().toBuffer();
  return { data, width, height };
};

// The scale and shift that best map the artwork onto the model's redrawn copy
// of it: drawn(at + p * s + d) ~ art(p), searched on quarter-size greyscale.
export async function findShift(drawn, fitted, at, W, H, q = 4) {
  const dw = Math.round(W / q);
  const dh = Math.round(H / q);
  const fm = await sharp(fitted).metadata();
  const art = await gray(fitted, Math.round(fm.width / q), Math.round(fm.height / q));
  const img = await gray(drawn, dw, dh);
  const ax = at.left / q;
  const ay = at.top / q;
  const cost = (sx, sy, dx, dy) => {
    let sum = 0;
    let n = 0;
    for (let y = 0; y < art.height; y += 2) {
      const yy = Math.round(ay + y * sy + dy);
      if (yy < 0 || yy >= dh) continue;
      for (let x = 0; x < art.width; x += 2) {
        const xx = Math.round(ax + x * sx + dx);
        if (xx < 0 || xx >= dw) continue;
        const e = img.data[yy * dw + xx] - art.data[y * art.width + x];
        sum += e * e;
        n++;
      }
    }
    return n ? sum / n : Infinity;
  };
  let best = { s: 1, sx: 1, sy: 1, dx: 0, dy: 0, e: cost(1, 1, 0, 0) };
  for (let s = 0.92; s <= 1.08; s += 0.01) {
    for (let dx = -12; dx <= 12; dx += 2) {
      for (let dy = -12; dy <= 12; dy += 2) {
        const e = cost(s, s, dx, dy);
        if (e < best.e) best = { s, sx: s, sy: s, dx, dy, e };
      }
    }
  }
  const coarse = best;
  for (let sx = coarse.s - 0.012; sx <= coarse.s + 0.012; sx += 0.003) {
    for (let sy = coarse.s - 0.012; sy <= coarse.s + 0.012; sy += 0.003) {
      for (let dx = coarse.dx - 2; dx <= coarse.dx + 2; dx += 0.5) {
        for (let dy = coarse.dy - 2; dy <= coarse.dy + 2; dy += 0.5) {
          const e = cost(sx, sy, dx, dy);
          if (e < best.e) best = { sx, sy, dx, dy, e };
        }
      }
    }
  }
  return { sx: best.sx, sy: best.sy, dx: best.dx * q, dy: best.dy * q, e: best.e };
}

// The model's canvas warped so its copy of the artwork sits where the artwork
// is pasted, and its painted surround meets the artwork without a jump.
async function alignTo(drawn, fitted, at, W, H) {
  const { sx, sy, dx, dy } = await findShift(drawn, fitted, at, W, H);
  const rw = Math.round(W / sx);
  const rh = Math.round(H / sy);
  const pad = 128;
  const left = Math.round((at.left + dx) / sx - at.left) + pad;
  const top = Math.round((at.top + dy) / sy - at.top) + pad;
  const grown = await sharp(drawn).resize(rw, rh, { fit: 'fill' })
    .extend({ top: pad, bottom: pad + H, left: pad, right: pad + W, extendWith: 'mirror' }).png().toBuffer();
  return sharp(grown).extract({ left: Math.max(0, left), top: Math.max(0, top), width: W, height: H }).png().toBuffer();
}
