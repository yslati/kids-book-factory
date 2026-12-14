// /btk share (lib/btk-bot.js): a share link for a cover made outside the
// storefront. The image posted in Discord is stored in R2 like a preview
// cover (lib/cover-image.js, previews/<name>_..._<id>.jpg), then gets the
// same short link a storefront cover gets (lib/share-store.js), opening the
// book's preview page with that cover. The child's photo is stored like a
// storefront upload and kept on the cover's preview record, where an order
// finds it (lib/order-feed.js previewPhoto).

import { coverForStorage } from './cover-image.js';
import { shrinkPhoto } from './child-photo.js';
import { newGenerationId, photoKey as photoKeyFor, previewKey } from './object-names.js';
import { savePreviewRecord } from './preview-record.js';
import { coverUrl, putObject } from './r2.js';
import { TEAM_PARAM, mintPreviewLink } from './share-store.js';

const MAX_BYTES = 10 * 1024 * 1024;
const FETCH_MS = 8000;
const IMAGE_TYPES = /^image\/(jpeg|png|webp)$/;
// Discord serves attachments from its own CDN only.
const DISCORD_CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//;

// What is wrong with a Discord attachment, or ''; what names it in the answer.
export function attachmentProblem(attachment, what = 'cover') {
  if (!attachment || !DISCORD_CDN.test(attachment.url || '')) return 'Attach the ' + what + ' image.';
  if (!IMAGE_TYPES.test(attachment.content_type || '')) return 'The ' + what + ' must be a JPEG, PNG or WebP image.';
  if (!(attachment.size > 0) || attachment.size > MAX_BYTES) return 'The ' + what + ' must be under 10 MB.';
  return '';
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) });
  if (!res.ok) throw new Error('image download ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('image too large');
  return { buf, contentType: res.headers.get('content-type') || '' };
}

// Stores the cover and the child's photo and mints the cover's link. cover is
// { attachment, photo, childName, handle, bookTitle, age, language: { code } },
// attachment and photo being Discord attachments. Resolves { coverUrl,
// shareUrl, teamUrl }; shareUrl is '' when sharing is off or Upstash failed.
// Throws when the photo can't be read or kept: an order from a link without
// one can't be made.
export async function shareCover(redis, cover, { fetchImage = download, put = putObject } = {}) {
  const [{ buf, contentType }, photo] = await Promise.all([fetchImage(cover.attachment.url), fetchImage(cover.photo.url)]);
  const stored = await coverForStorage(buf, contentType || cover.attachment.content_type);
  // Upright and at most 1024px, as the generator gets it; null when it already is.
  const shrunk = await shrinkPhoto(photo.buf);
  const photoType = !shrunk && /png/.test(photo.contentType || cover.photo.content_type) ? 'image/png' : 'image/jpeg';
  const id = newGenerationId();
  const key = previewKey({
    childName: cover.childName, age: cover.age, language: cover.language.code,
    bookTitle: cover.bookTitle, themeId: cover.handle, id, ext: stored.ext
  });
  const photoKey = photoKeyFor({
    childName: cover.childName, age: cover.age, language: cover.language.code, id, ext: photoType === 'image/png' ? 'png' : 'jpg'
  });
  await Promise.all([put(key, stored.body, stored.contentType), put(photoKey, shrunk || photo.buf, photoType)]);
  const link = coverUrl(key);
  // No themeId: the free fix needs one, and would repaint a hand-made cover.
  await savePreviewRecord(redis, id, {
    childName: cover.childName, age: cover.age, bookTitle: cover.bookTitle, coverUrl: link, photoKey, language: cover.language.code
  });
  const teamUrl = await mintPreviewLink(redis, {
    generationId: id, themeId: cover.handle, bookTitle: cover.bookTitle,
    childName: cover.childName, age: cover.age, language: cover.language.code, coverUrl: link
  });
  const shareUrl = teamUrl.replace(new RegExp('[?&]' + TEAM_PARAM + '=1$'), '');
  return { coverUrl: link, shareUrl, teamUrl };
}
