// Brings the drawn artwork up to print resolution: the image model draws at
// about 126 dpi for the printed size, so every artwork is upscaled 2.5x by
// SeedVR2 on fal (about 315 dpi), which adds real detail instead of the soft
// pixels a plain resize gives. Printed text and faces are kept.

import { fal } from '@fal-ai/client';

export const UPSCALE_MODEL = 'fal-ai/seedvr/upscale/image';
export const UPSCALE_FACTOR = 2.5;
// fal's price per output megapixel (checked 7 December 2026).
export const USD_PER_MP = 0.001;

export const upscaleConfigured = () => Boolean(process.env.FAL_KEY);

// Upscales the image at url (fetchable by fal); resolves { jpeg, cost }.
export async function upscaleImage(url, { factor = UPSCALE_FACTOR, subscribe = (m, o) => fal.subscribe(m, o), fetchImpl = fetch } = {}) {
  const res = await subscribe(UPSCALE_MODEL, { input: { image_url: url, upscale_factor: factor, output_format: 'jpg' }, logs: false, timeout: 200000 });
  const image = res && res.data && res.data.image;
  if (!image || !image.url) throw new Error('upscale-empty');
  const got = await fetchImpl(image.url, { signal: AbortSignal.timeout(60000) });
  if (!got.ok) throw new Error('upscale-download-' + got.status);
  const jpeg = Buffer.from(await got.arrayBuffer());
  const mp = ((Number(image.width) || 0) * (Number(image.height) || 0)) / 1e6;
  return { jpeg, cost: mp * USD_PER_MP };
}
