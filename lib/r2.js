// Cloudflare R2 (S3-compatible) helpers: presigned PUT for the browser upload,
// and a server-side upload for the generated cover. Photo + cover persist here
// so the order keeps permanent URLs (fal's URLs are temporary).

// The S3 SDK is loaded on first use: most functions import this file only for
// the URL helpers and would otherwise pay its start-up CPU on every cold start.
let sdk = null;

function s3() {
  if (!sdk) sdk = import('@aws-sdk/client-s3').then((m) => ({ ...m, client: newClient(m.S3Client) })).catch((e) => { sdk = null; throw e; });
  return sdk;
}

function newClient(S3Client) {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
    },
    // AWS SDK v3 adds a default CRC32 checksum to (presigned) PUTs. The signed
    // value is the checksum of empty content, so a real browser upload fails on
    // R2 with a checksum mismatch. Only add checksums when explicitly required.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED'
  });
}

const BUCKET = process.env.R2_BUCKET;
const PUBLIC_BASE = (process.env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
// Covers are handed out on our own address (https://images.booktokids.com, a
// vercel.json rewrite to the bucket) when COVERS_BASE_URL is set. Photos stay
// on the bucket URL: that address never serves photos/.
function base(name) {
  return (process.env[name] || '').replace(/\/+$/, '');
}

export function r2Configured() {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      BUCKET &&
      PUBLIC_BASE
  );
}

export function publicUrl(key) {
  return PUBLIC_BASE + '/' + key;
}

// The link handed out for a cover (previews/…).
export function coverUrl(key) {
  return (base('COVERS_BASE_URL') || PUBLIC_BASE) + '/' + key;
}

// The link handed out for a book file (books/…: PDF, pages, print cover), to
// the team and to Gelato. Our own code reads them from the bucket address.
export function bookUrl(key) {
  return (base('COVERS_BASE_URL') || PUBLIC_BASE) + '/' + key;
}

// Every address our covers are served from, newest first.
export function coverBases() {
  return [base('COVERS_BASE_URL'), base('R2_PUBLIC_BASE_URL')].filter((b, i, all) => b && all.indexOf(b) === i);
}

// Presigned PUT the browser uses to upload a photo directly to R2. With a
// size, Content-Length is signed too, so R2 refuses a body of any other size.
export async function presignPut(key, contentType, { size, expiresIn = 600 } = {}) {
  const [{ client, PutObjectCommand }, { getSignedUrl }] = await Promise.all([s3(), import('@aws-sdk/s3-request-presigner')]);
  const cmd = new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    ContentType: contentType,
    ...(size ? { ContentLength: size } : {})
  });
  return getSignedUrl(client, cmd, {
    expiresIn,
    ...(size ? { signableHeaders: new Set(['content-length', 'content-type']) } : {})
  });
}

// { size, contentType } of a stored object, or null when there is none.
export async function headObject(key) {
  const { client, HeadObjectCommand } = await s3();
  try {
    const out = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return { size: Number(out.ContentLength) || 0, contentType: out.ContentType || '' };
  } catch (e) {
    if (e && (e.name === 'NotFound' || (e.$metadata && e.$metadata.httpStatusCode === 404))) return null;
    throw e;
  }
}

// The first bytes of a stored object.
export async function readStart(key, bytes) {
  const { client, GetObjectCommand } = await s3();
  const out = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: 'bytes=0-' + (bytes - 1) }));
  return Buffer.from(await out.Body.transformToByteArray());
}

// The objects under a prefix: [{ key, size, at }] (at in ms), up to max.
export async function listObjects(prefix, max = 1000) {
  const { client, ListObjectsV2Command } = await s3();
  const out = [];
  let token;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, max - out.length) }));
    for (const o of page.Contents || []) out.push({ key: o.Key, size: Number(o.Size) || 0, at: o.LastModified ? new Date(o.LastModified).getTime() : 0 });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token && out.length < max);
  return out;
}

// Server-side copy inside the bucket; the bytes never leave R2.
export async function copyObject(from, to) {
  const { client, CopyObjectCommand } = await s3();
  await client.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: BUCKET + '/' + from, Key: to }));
}

export async function deleteObject(key) {
  const { client, DeleteObjectCommand } = await s3();
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

// Server-side upload of the generated cover (fetched from fal) into R2.
export async function putObject(key, body, contentType) {
  const { client, PutObjectCommand } = await s3();
  await client.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType
    })
  );
  return publicUrl(key);
}

// putObject for a cover: resolves the cover's link (coverUrl).
export async function putCover(key, body, contentType) {
  await putObject(key, body, contentType);
  return coverUrl(key);
}
