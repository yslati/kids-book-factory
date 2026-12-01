// The upload page's calls (the theme's /pages/upload, lib/customer-upload.js),
// served by api/upload-url.js as POST bodies with an action:
//
//   { action: 'customer-link', code }
//     → { expires_at, max_file_bytes, left_bytes, left_files, types }
//   { action: 'customer-file', code, content_type, size }
//     → { put_url, key, content_type }: PUT the file there with that type
//   { action: 'customer-done', code, key }   after each PUT, whether it worked
//     → { ok: true } once checked, posted to #customer-upload and the sheet
//
// Errors: 400 bad-code | bad-type | bad-key, 410 expired, 413 too-large,
// 409 link-full | too-many-files, 422 not-an-image, 404 missing,
// 429 rate-limited.

import { waitUntil } from '@vercel/functions';
import { COLORS, code as codeSpan, customerLink, field, finish, place, postToDiscord, visitorOf } from './discord.js';
import { checkRateLimit } from './ratelimit.js';
import { deleteObject, headObject, presignPut, publicUrl, readStart } from './r2.js';
import { TABS, appendRows, placeOf } from './sheet.js';
import { storeOrigin } from './store-links.js';
import {
  IMAGE_TYPES, MAX_FILE_BYTES, MAX_LINK_BYTES, MAX_LINK_FILES, PUT_SECONDS,
  claimPending, displayName, isActive, linkUsage, megabytes, readLink, releaseUpload, reserveUpload, sniffImage, uploadPageUrl
} from './customer-upload.js';

const STATUS = { 'bad-type': 400, 'too-large': 413, 'link-full': 409, 'too-many-files': 409 };
// HEIC isn't shown by Discord; those are posted as a link only.
const SHOWN = new Set(['image/jpeg', 'image/png', 'image/webp']);

function deadline(link) {
  return new Date(Number(link.expiresAt)).toISOString();
}

// A Customer uploads row (lib/sheet.js): event is 'Link created', 'Link extended', 'Link expired' or 'Photo
// uploaded'; photo is { url, size, type, files, bytes } for an upload.
export function uploadRow(event, code, link, { photo = null, visitor = null } = {}) {
  const where = visitor ? placeOf(visitor) : {};
  return {
    Date: new Date().toISOString(),
    Event: event,
    Folder: 'customer/' + link.folder + '/',
    'Upload link': storeOrigin() ? uploadPageUrl(storeOrigin(), code) : code,
    Expires: deadline(link),
    Photo: photo ? photo.url : '',
    Size: photo ? megabytes(photo.size) : '',
    Type: photo ? photo.type : '',
    'Photos on link': photo ? photo.files : '',
    'Used on link': photo ? megabytes(photo.bytes) + ' of ' + megabytes(MAX_LINK_BYTES) : '',
    Customer: link.input,
    'Customer ID': link.customer || '',
    'Visitor ID': link.visitor || '',
    By: link.by || '',
    Country: where.Country || '',
    City: where.City || '',
    Device: where.Device || ''
  };
}

// The #customer-upload forum post a link's messages go in: one per folder,
// named after the customer, so a renewed link adds to the same post.
export function uploadThread(link) {
  return { key: link.folder, name: displayName(link) };
}

// A short line in the customer's forum post: a link made, extended, ended,
// or expired unused.
export function linkNote(code, link, title, color = COLORS.info) {
  return {
    thread: uploadThread(link),
    embeds: [finish({
      color,
      title,
      description: storeOrigin() ? uploadPageUrl(storeOrigin(), code) : '',
      fields: [
        field('Link ends', '<t:' + Math.floor(Number(link.expiresAt) / 1000) + ':f>'),
        field('Folder', codeSpan('customer/' + link.folder + '/', 140), false)
      ],
      timestamp: new Date().toISOString()
    })]
  };
}

export function uploadEmbed(code, link, photo, visitor) {
  return finish({
    color: COLORS.success,
    title: '📷 Photo from ' + displayName(link),
    url: photo.url,
    description: SHOWN.has(photo.type) ? '' : '[Open the ' + photo.type.replace('image/', '').toUpperCase() + ' photo](' + photo.url + ') (Discord can\'t show this type)',
    image: SHOWN.has(photo.type) ? { url: photo.url } : undefined,
    fields: [
      field('Folder', codeSpan('customer/' + link.folder + '/', 140), false),
      field('Size', megabytes(photo.size)),
      field('On this link', photo.files + ' photos · ' + megabytes(photo.bytes) + ' of ' + megabytes(MAX_LINK_BYTES)),
      field('Link expires', '<t:' + Math.floor(Number(link.expiresAt) / 1000) + ':R>'),
      link.customer && field('Shopify customer', customerLink(link.customer)),
      link.visitor && field('Visitor', codeSpan(link.visitor, 40)),
      field('Sent from', place(visitor)),
      field('Code', codeSpan(code, 12))
    ],
    timestamp: new Date().toISOString()
  });
}

async function publish(code, link, photo, visitor) {
  await Promise.all([
    postToDiscord('uploads', { thread: uploadThread(link), embeds: [uploadEmbed(code, link, photo, visitor)] }),
    appendRows(TABS.uploads, [uploadRow('Photo uploaded', code, link, { photo, visitor })])
  ]);
}

// Checks an upload that has arrived: there, no bigger than reserved, and an
// image. Resolves { type, size } or { error }; a bad file is deleted.
async function check(key, size, r2) {
  const head = await r2.headObject(key);
  if (!head) return { error: 'missing' };
  const type = head.size > 0 && head.size <= Math.min(size, MAX_FILE_BYTES) ? sniffImage(await r2.readStart(key, 16)) : '';
  if (type) return { type, size: head.size };
  await r2.deleteObject(key);
  return { error: 'not-an-image' };
}

const R2 = { headObject, readStart, deleteObject, presignPut };

export async function handleCustomerUpload(req, res, body, { redis, r2 = R2, later = waitUntil, rateLimit = checkRateLimit, now = Date.now } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  if (!redis) return res.status(503).json({ error: 'not-configured' });
  const rl = await rateLimit(req, 'customer-upload');
  if (!rl.success) return res.status(429).json({ error: 'rate-limited' });

  const code = String(body.code || '');
  const link = await readLink(redis, code);
  if (!link) return res.status(code ? 410 : 400).json({ error: code ? 'expired' : 'bad-code' });
  const active = isActive(link, now());

  if (body.action === 'customer-link') {
    if (!active) return res.status(410).json({ error: 'expired' });
    const use = await linkUsage(redis, code);
    return res.status(200).json({
      expires_at: deadline(link),
      max_file_bytes: MAX_FILE_BYTES,
      left_bytes: Math.max(0, MAX_LINK_BYTES - use.bytes),
      left_files: Math.max(0, MAX_LINK_FILES - use.files),
      types: Object.keys(IMAGE_TYPES)
    });
  }

  if (body.action === 'customer-file') {
    if (!active) return res.status(410).json({ error: 'expired' });
    const contentType = String(body.content_type || '').toLowerCase();
    const made = await reserveUpload(redis, code, link, { contentType, size: body.size }, now());
    if (made.error) return res.status(STATUS[made.error]).json({ error: made.error });
    const putUrl = await r2.presignPut(made.key, contentType, { size: made.size, expiresIn: PUT_SECONDS });
    return res.status(200).json({ put_url: putUrl, key: made.key, content_type: contentType });
  }

  if (body.action === 'customer-done') {
    const key = String(body.key || '');
    const size = key.startsWith('customer/' + link.folder + '/') ? await claimPending(redis, code, key) : 0;
    if (!size) return res.status(400).json({ error: 'bad-key' });
    const checked = await check(key, size, r2);
    if (checked.error) {
      await releaseUpload(redis, code, size);
      return res.status(checked.error === 'missing' ? 404 : 422).json({ error: checked.error });
    }
    const use = await linkUsage(redis, code);
    const photo = { url: publicUrl(key), size: checked.size, type: checked.type, files: use.files, bytes: use.bytes };
    later(publish(code, link, photo, visitorOf(req)).catch((e) => console.warn('[upload] not posted:', (e && e.message) || e)));
    return res.status(200).json({ ok: true });
  }

  return res.status(400).json({ error: 'bad-action' });
}
