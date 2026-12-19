// fal.ai cover generation with Google's Nano Banana 3 edit. It takes the cover
// and the child's photo as image_urls and redraws the cover's character as the
// child. Billed by tokens: $0.055-0.067 a cover at 1K (five covers, 2026-12-12),
// with the exact cost in each response.
//
// Last in the generation chain; see CHAIN in lib/generate.js.
//
// Auth: FAL_KEY env var (read automatically by @fal-ai/client).

import { fal } from '@fal-ai/client';

const MODEL = 'google/nano-banana-3/edit';
// The longest prompt the model takes.
export const MAX_PROMPT_CHARS = 50000;

export function falConfigured() {
  return Boolean(process.env.FAL_KEY);
}

// Generate a cover. coverUrl + childUrl must be publicly fetchable by fal.
// Returns { url, cost }: the image hosted by fal and its price in USD (undefined
// when fal doesn't report one). Throws on failure, or once
// timeoutMs passes - fal is asked to cancel, but a job that already started may
// still finish and be billed.
export async function generateWithFal(coverUrl, childUrl, prompt, { timeoutMs } = {}) {
  const input = {
    prompt: prompt,
    image_urls: [coverUrl, childUrl],
    num_images: 1,
    aspect_ratio: 'auto',  // preserve the cover's aspect ratio
    resolution: '1K',
    output_format: 'jpeg'
  };

  const result = await fal.subscribe(MODEL, { input, logs: false, timeout: timeoutMs });
  const images = result && result.data && result.data.images;
  if (!images || !images.length || !images[0].url) {
    throw new Error('fal-empty');
  }
  const usage = result.data.usage;
  return { url: images[0].url, cost: usage && typeof usage.cost === 'number' ? usage.cost : undefined };
}
