// The printed book's shape: what the image model draws (units) and how the
// pages sit in Gelato's photo-book PDF.
//
// Gelato photo book PDF (support.gelato.com/en/articles/8996282): one file,
// page 1 the cover spread (back, spine, front), page 2 and the last page blank
// endpapers, the inner pages one per PDF page in between. Inner pages carry a
// 3 mm bleed on every side (article 8996349). The cover spread's areas come
// from Gelato's cover-dimensions API (lib/book/gelato.js) per product.

export const TRIM_MM = 200;
export const BLEED_MM = 3;
export const PAGE_MM = TRIM_MM + 2 * BLEED_MM;
export const STORY_PAGES = 32;

// The trimmed page side of a photo-book productUid ("…_pf_140x140-mm…").
export function trimOf(uid) {
  const m = /_pf_(\d+)x(\d+)-mm/.exec(String(uid || ''));
  return m ? Number(m[1]) : TRIM_MM;
}

// Print resolution; Gelato takes 150 to 300 dpi at actual size.
export const DPI = Math.min(300, Math.max(150, Number(process.env.BOOK_DPI) || 300));

export const px = (mm, dpi = DPI) => Math.round((mm / 25.4) * dpi);
export const pt = (mm) => (mm / 25.4) * 72;

// What gets drawn, in story order: page 1 alone, the 15 facing pairs 2-3 to
// 30-31, page 32 alone, then the back cover. The front cover is the parent's
// approved preview, used as it is.
export function units() {
  const out = [{ id: 'p01', pages: [1], kind: 'page' }];
  for (let left = 2; left < STORY_PAGES; left += 2) {
    out.push({ id: 's' + String(left).padStart(2, '0'), pages: [left, left + 1], kind: 'spread' });
  }
  out.push({ id: 'p' + STORY_PAGES, pages: [STORY_PAGES], kind: 'page' });
  out.push({ id: 'back', pages: [], kind: 'back' });
  return out;
}

export const unitLabel = (u) => (u.kind === 'back' ? 'back cover' : u.pages.length === 2 ? 'pages ' + u.pages.join('–') : 'page ' + u.pages[0]);

// Width / height each unit's artwork is cut to before it is placed.
export function unitAspect(unit) {
  return unit.kind === 'spread' ? 2 : 1;
}

// "Hardcover" / "Softcover" from the order's variant title.
export function bindingOf(variantTitle) {
  const t = String(variantTitle || '').toLowerCase();
  if (/hard/.test(t)) return 'hardcover';
  if (/soft|paper/.test(t)) return 'softcover';
  return '';
}

// The cover spread as page size and areas in mm, from Gelato's
// cover-dimensions response: the page is the outermost extent of the areas;
// the back panel runs from the left edge to the spine, the front from the
// spine to the right edge, and content*Size marks where the trimmed cover sits.
export function coverLayout(dims) {
  const areas = Object.entries(dims || {}).filter(([k, v]) => /Size$/.test(k) && v && typeof v === 'object');
  const box = (name) => {
    const a = dims && dims[name];
    if (!a) return null;
    return { left: Number(a.left) || 0, top: Number(a.top) || 0, width: Number(a.width) || 0, height: Number(a.height) || 0 };
  };
  const width = Math.max(0, ...areas.map(([, a]) => (Number(a.left) || 0) + (Number(a.width) || 0)));
  const height = Math.max(0, ...areas.map(([, a]) => (Number(a.top) || 0) + (Number(a.height) || 0)));
  const front = box('contentFrontSize');
  const back = box('contentBackSize');
  const spine = box('spineSize');
  if (!front || !back || !spine || !(width > 0) || !(height > 0)) throw new Error('gelato-cover-dimensions-incomplete');
  return { width, height, front, back, spine, edge: box('wraparoundEdgeSize') };
}
