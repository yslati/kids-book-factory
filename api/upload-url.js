// POST /api/upload-url
// Verifies the request (origin, Turnstile, rate limit), validates the file
// metadata, and returns a presigned R2 PUT URL the browser uses to upload the
// child's photo directly to storage.
//
// Body: { filename, content_type, size, theme_id, child_name, age, language,
//         turnstile_token, customer_id?, token_date?, customer_token? }
// → { presigned_put_url, photo_key, generation_id, preview_pass }
// photo_key is named after the child: photos/<name>_<age>_<language>_<id>.<ext>
// (see lib/object-names.js).
// preview_pass is true when /preview can skip its own Turnstile check for this
// generation (lib/preview-pass.js); false means /preview needs a fresh token.
// 429 → { error: 'rate-limited', login_required, remaining: 0 }
//
// A body with a customer-* action is the customer upload page instead
// (lib/customer-upload-handler.js), gated by its link's code rather than
// Turnstile. It lives here because the Hobby plan allows 12 functions.

import { applyCors, isOriginAllowed } from '../lib/cors.js';
import { verifyTurnstile } from '../lib/turnstile.js';
import { grantPreviewPass } from '../lib/preview-pass.js';
import { getRedis } from '../lib/redis.js';
import { checkRateLimit, clientIp } from '../lib/ratelimit.js';
import { presignPut, r2Configured } from '../lib/r2.js';
import { verifyCustomerToken } from '../lib/customer-token.js';
import { newGenerationId, photoKey as photoKeyFor } from '../lib/object-names.js';
import { withReporting } from '../lib/report.js';
import { countUpload } from '../lib/visitor-counts.js';
import { waitUntil } from '@vercel/functions';
import { handleCustomerUpload } from '../lib/customer-upload-handler.js';

const MAX_MB = parseInt(process.env.MAX_UPLOAD_MB || '10', 10);
const ALLOWED_TYPES = ['image/jpeg', 'image/png'];

export default withReporting(handler);

async function handler(req, res) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'method-not-allowed' });
  if (!isOriginAllowed(req)) {
    console.warn('[upload-url] 403 forbidden-origin:', req.headers.origin || '(none)');
    return res.status(403).json({ error: 'forbidden-origin' });
  }

  if (!r2Configured()) return res.status(503).json({ error: 'storage-not-configured' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  if (/^customer-/.test(String(body.action || ''))) return handleCustomerUpload(req, res, body, { redis: getRedis() });

  const ok = await verifyTurnstile(body.turnstile_token, clientIp(req));
  if (!ok) {
    console.warn('[upload-url] 403 challenge-failed:', body.turnstile_token ? 'token rejected' : 'no token');
    return res.status(403).json({ error: 'challenge-failed' });
  }

  // Signed-in shoppers get the roomier upload allowance keyed to their account.
  // No IP backstop here - this endpoint only presigns a PUT (no paid work), and
  // /preview carries the cap that actually protects spend.
  const customer = verifyCustomerToken(body);
  const rl = await checkRateLimit(
    req,
    customer.valid ? 'upload-cust' : 'upload',
    customer.valid ? customer.customerId : null
  );
  if (!rl.success) {
    return res.status(429).json({
      error: 'rate-limited',
      login_required: !customer.valid,
      remaining: 0
    });
  }

  const contentType = String(body.content_type || '');
  const size = Number(body.size || 0);
  if (ALLOWED_TYPES.indexOf(contentType) === -1) {
    return res.status(400).json({ error: 'bad-type' });
  }
  if (!size || size > MAX_MB * 1024 * 1024) {
    return res.status(400).json({ error: 'too-large' });
  }

  const generationId = newGenerationId();
  const ext = contentType === 'image/png' ? 'png' : 'jpg';
  const photoKey = photoKeyFor({
    childName: body.child_name,
    age: body.age,
    language: body.language,
    id: generationId,
    ext
  });

  try {
    const presignedPutUrl = await presignPut(photoKey, contentType);
    const previewPass = await grantPreviewPass(getRedis(), generationId);
    // For the #previews cards' "2nd upload" count; never delays the response.
    waitUntil(countUpload(getRedis(), req, customer.valid ? customer.customerId : null));
    return res.status(200).json({
      presigned_put_url: presignedPutUrl,
      photo_key: photoKey,
      generation_id: generationId,
      preview_pass: previewPass
    });
  } catch (e) {
    console.error('[upload-url] presign failed:', (e && e.message) || e);
    return res.status(500).json({ error: 'presign-failed' });
  }
}
