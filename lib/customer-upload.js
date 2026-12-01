// Customer photo uploads: a private page (the theme's /pages/upload?c=<code>)
// where a customer sends us photos that chat attachments lose. The team makes
// a link with /btk upload (lib/btk-bot.js); without one the page does nothing,
// so it can't be used to fill R2.
//
// Each link has a short code, lives 24 hours and writes to its own folder,
// customer/<email or name>/ in R2. Asking again for a folder whose link is
// still active returns that link; once it has expired a new code writes to
// the same folder, keeping the files already there. Per link: files up to
// MAX_FILE_BYTES, MAX_LINK_BYTES in all, MAX_LINK_FILES files.
//
// The browser uploads straight to R2 with a presigned PUT whose type and size
// are signed (R2 refuses any other size). The space is reserved first, then
// each upload is checked: the stored bytes must start like a JPEG, PNG, WebP
// or HEIC image, or the file is deleted and its space released. Checked
// photos are posted to #customer-upload and the sheet's Customer uploads tab.
//
// An active link can be extended a day at a time, up to MAX_AHEAD_SECONDS
// ahead, or ended early. Once a day, links that expired with no photo are
// listed in #customer-upload (lib/cron/upload-reminders.js).
//
// Upstash, all kept for the link's life plus KEEP_SECONDS, so a photo that
// finishes just as the link expires is still checked and posted, and the
// daily reminder can still read the link:
//   kbf:upl:<code>           { folder, input, customer, visitor, by, createdAt, expiresAt }
//   kbf:upl-folder:<folder>  its latest <code>, kept FOLDER_DAYS
//   kbf:upl-use:<code>       { bytes, files } reserved
//   kbf:upl-pending:<code>   { <R2 key>: size } uploads not yet checked
//   kbf:upl-ends             codes by expiry time, for the daily reminder

import { createHash, randomInt } from 'node:crypto';

export const LINK_SECONDS = 24 * 60 * 60;
const KEEP_SECONDS = 2 * 24 * 60 * 60;
// An extended link ends at most this far from now.
export const MAX_AHEAD_SECONDS = 3 * 24 * 60 * 60;
// How long a folder remembers its last link, to tell a renewal from a first link.
const FOLDER_SECONDS = 90 * 24 * 60 * 60;
const MB = 1024 * 1024;
export const MAX_FILE_BYTES = 25 * MB;
export const MAX_LINK_BYTES = 50 * MB;
export const MAX_LINK_FILES = 30;
// Time to finish one upload on a slow phone connection.
export const PUT_SECONDS = 15 * 60;

export const IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif'
};

// No 0/O, 1/l/I: the code may be read out or retyped. 55^8 ≈ 8e13 codes.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE = /^[a-zA-Z0-9]{8}$/;
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,190}\.[^\s@"\\]{2,}$/;

const linkKey = (code) => 'kbf:upl:' + code;
const folderKey = (folder) => 'kbf:upl-folder:' + folder;
const useKey = (code) => 'kbf:upl-use:' + code;
const pendingKey = (code) => 'kbf:upl-pending:' + code;
const ENDS_KEY = 'kbf:upl-ends';

export function isUploadCode(value) {
  return CODE.test(String(value || ''));
}

export function newUploadCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export function isEmail(text) {
  return EMAIL.test(String(text || '').trim());
}

// The folder name for what the team typed: an email as it is (lowercased),
// anything else as a slug. A name with no Latin letters or digits gets a
// short hash of itself, so it still names one folder.
export function folderOf(input) {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (isEmail(text)) return text.toLowerCase().replace(/[^a-z0-9@._+-]/g, '-').slice(0, 120);
  const slug = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return slug || 'name-' + createHash('sha256').update(text).digest('hex').slice(0, 10);
}

// What the team typed, safe for an embed title: markdown characters removed,
// @ kept for emails (posts never ping: mentions are disabled).
export function displayName(link) {
  return String((link && link.input) || '').replace(/[*_~`|>#<[\]\\]/g, '').replace(/\s+/g, ' ').trim();
}

export function uploadPageUrl(origin, code) {
  return origin.replace(/\/+$/, '') + '/pages/upload?c=' + code;
}

// Upstash may hand back an already-parsed object or a JSON string.
function parse(row) {
  if (!row) return null;
  if (typeof row !== 'string') return row;
  try { return JSON.parse(row); } catch (e) { return null; }
}

export async function readLink(redis, code) {
  return isUploadCode(code) ? parse(await redis.get(linkKey(code))) : null;
}

export function isActive(link, now = Date.now()) {
  return Boolean(link && Number(link.expiresAt) > now);
}

export async function linkUsage(redis, code) {
  const use = (await redis.hgetall(useKey(code))) || {};
  return { bytes: Number(use.bytes) || 0, files: Number(use.files) || 0 };
}

// The folder's active link, or a new one. who is { input, customer, visitor,
// by }. Resolves { code, link, reused, renewed }: renewed when the folder had
// a link that has expired (its files stay).
export async function openLink(redis, who, now = Date.now()) {
  const folder = folderOf(who.input);
  if (!folder) throw new Error('empty folder');
  const previous = await redis.get(folderKey(folder));
  if (isUploadCode(previous)) {
    const link = await readLink(redis, previous);
    if (isActive(link, now)) return { code: previous, link, reused: true, renewed: false };
  }
  const link = {
    folder,
    input: String(who.input).trim().slice(0, 120),
    customer: who.customer || '',
    visitor: who.visitor || '',
    by: who.by || '',
    createdAt: now,
    expiresAt: now + LINK_SECONDS * 1000
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newUploadCode();
    if (await redis.set(linkKey(code), JSON.stringify(link), { nx: true, ex: LINK_SECONDS + KEEP_SECONDS })) {
      await Promise.all([
        redis.set(folderKey(folder), code, { ex: FOLDER_SECONDS }),
        redis.zadd(ENDS_KEY, { score: link.expiresAt, member: code })
      ]);
      return { code, link, reused: false, renewed: isUploadCode(previous) };
    }
  }
  throw new Error('no free upload code after 3 attempts');
}

// Ends an active link now; uploads already under way can still finish. It
// gets no reminder, as it was ended on purpose. Resolves the updated link,
// or null when it was already expired or unknown.
export async function expireLink(redis, code, by = '', now = Date.now()) {
  const link = await readLink(redis, code);
  if (!isActive(link, now)) return null;
  const ended = { ...link, expiresAt: now, expiredBy: String(by).slice(0, 80) };
  await Promise.all([
    redis.set(linkKey(code), JSON.stringify(ended), { ex: KEEP_SECONDS }),
    redis.zrem(ENDS_KEY, code)
  ]);
  return ended;
}

// Adds LINK_SECONDS to an active link, ending no later than
// MAX_AHEAD_SECONDS from now. Resolves { link, added } (added in ms, 0 at the
// cap), or null when it has expired or is unknown.
export async function extendLink(redis, code, by = '', now = Date.now()) {
  const link = await readLink(redis, code);
  if (!isActive(link, now)) return null;
  const old = Number(link.expiresAt);
  const expiresAt = Math.max(old, Math.min(old + LINK_SECONDS * 1000, now + MAX_AHEAD_SECONDS * 1000));
  if (expiresAt === old) return { link, added: 0 };
  const longer = { ...link, expiresAt, extendedBy: String(by).slice(0, 80) };
  const ttl = Math.ceil((expiresAt - now) / 1000) + KEEP_SECONDS;
  await Promise.all([
    redis.set(linkKey(code), JSON.stringify(longer), { ex: ttl }),
    redis.expire(useKey(code), ttl),
    redis.expire(pendingKey(code), ttl),
    redis.zadd(ENDS_KEY, { score: expiresAt, member: code })
  ]);
  return { link: longer, added: expiresAt - old };
}

// Links that have expired since the last call, each once: [{ code, link,
// usage }] for those that got no photo.
export async function unusedExpired(redis, now = Date.now()) {
  const codes = ((await redis.zrange(ENDS_KEY, 0, now, { byScore: true })) || []).map(String);
  if (!codes.length) return [];
  await redis.zrem(ENDS_KEY, ...codes);
  const found = await Promise.all(codes.map(async (code) => {
    const link = await readLink(redis, code);
    return link ? { code, link, usage: await linkUsage(redis, code) } : null;
  }));
  return found.filter((f) => f && f.usage.files === 0);
}

// The photos in a folder, newest first: [{ key, size, at }].
export async function folderPhotos(list, folder) {
  const objects = await list('customer/' + folder + '/');
  return objects.sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : -1));
}

function objectStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

export function objectKey(folder, contentType, now = Date.now()) {
  return 'customer/' + folder + '/' + objectStamp(now) + '-' + newUploadCode().slice(0, 6) + '.' + IMAGE_TYPES[contentType];
}

// Reserves room for one file. Resolves { key } or { error } where error is
// 'bad-type', 'too-large', 'link-full' or 'too-many-files'. Each counter is
// raised first and put back when over, so parallel uploads can't overshoot.
export async function reserveUpload(redis, code, link, { contentType, size }, now = Date.now()) {
  if (!IMAGE_TYPES[contentType]) return { error: 'bad-type' };
  const bytes = Math.floor(Number(size));
  if (!(bytes > 0) || bytes > MAX_FILE_BYTES) return { error: 'too-large' };
  const ttl = Math.max(60, Math.ceil((Number(link.expiresAt) - now) / 1000) + KEEP_SECONDS);
  const files = Number(await redis.hincrby(useKey(code), 'files', 1));
  if (files > MAX_LINK_FILES) {
    await redis.hincrby(useKey(code), 'files', -1);
    return { error: 'too-many-files' };
  }
  const used = Number(await redis.hincrby(useKey(code), 'bytes', bytes));
  if (used > MAX_LINK_BYTES) {
    await release(redis, code, bytes);
    return { error: 'link-full' };
  }
  const key = objectKey(link.folder, contentType, now);
  await Promise.all([
    redis.hset(pendingKey(code), { [key]: bytes }),
    redis.expire(useKey(code), ttl),
    redis.expire(pendingKey(code), ttl)
  ]);
  return { key, size: bytes };
}

async function release(redis, code, bytes) {
  await Promise.all([redis.hincrby(useKey(code), 'bytes', -bytes), redis.hincrby(useKey(code), 'files', -1)]);
}

// Takes a reserved upload off the pending list: its size, or 0 when it isn't
// one of this link's (or was already checked), so each is posted once.
export async function claimPending(redis, code, key) {
  const size = Number(await redis.hget(pendingKey(code), key)) || 0;
  if (!size) return 0;
  return Number(await redis.hdel(pendingKey(code), key)) === 1 ? size : 0;
}

// Gives back a claimed upload's room (it never arrived, or wasn't an image).
export function releaseUpload(redis, code, size) {
  return release(redis, code, size);
}

// The image type the first bytes of a file show, or ''.
export function sniffImage(buf) {
  const b = Buffer.from(buf || []);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    if (/^(heic|heix|heim|heis|hevc|hevx|hevm|hevs)$/.test(brand)) return 'image/heic';
    if (/^(mif1|msf1|heif)$/.test(brand)) return 'image/heif';
  }
  return '';
}

export function megabytes(bytes) {
  return (Number(bytes) / MB).toFixed(1) + ' MB';
}

// "23 h 41 min", "12 min"; "expired" at or past the end.
export function timeLeft(expiresAt, now = Date.now()) {
  const minutes = Math.floor((Number(expiresAt) - now) / 60000);
  if (!(minutes > 0)) return 'expired';
  const h = Math.floor(minutes / 60);
  return (h ? h + ' h ' : '') + (minutes % 60) + ' min';
}
