// POST /api/webhook/<source>  (/shopify-webhook, /judgeme-webhook, /gelato-webhook)
// Store webhooks in one function: the Hobby plan allows 12 functions per
// deployment. Each source checks its own signature over the raw body (Gelato
// signs nothing; its handler reads the order back from Gelato instead).

import shopify from '../../lib/webhooks/shopify.js';
import judgeme from '../../lib/webhooks/judgeme.js';
import gelato from '../../lib/webhooks/gelato.js';

// Signatures cover the exact bytes sent (lib/raw-body.js).
export const config = { api: { bodyParser: false } };

const SOURCES = { shopify, judgeme, gelato };

export default async function handler(req, res) {
  const run = SOURCES[String((req.query && req.query.source) || '')];
  if (!run) return res.status(404).json({ error: 'unknown-webhook' });
  return run(req, res);
}
