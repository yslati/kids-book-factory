// Read-only check of the Gelato setup: for each binding, the cover layout
// Gelato gives for the page count, and a price quote (book + shipping) to a
// sample address. Creates no order.
//
//   GELATO_API_KEY=… node scripts/gelato-check.mjs [country] [pageCount…]
//   e.g. node --env-file=.env scripts/gelato-check.mjs US 32 34

import { coverDimensions, pageCount, productUid } from '../lib/book/gelato.js';
import { coverLayout } from '../lib/book/spec.js';

const SAMPLE = {
  US: { country: 'US', state: 'NY', city: 'New York', postCode: '11203', addressLine1: '451 Clarkson Ave' },
  GB: { country: 'GB', city: 'London', postCode: 'SW1A 1AA', addressLine1: '10 Downing Street' },
  FR: { country: 'FR', city: 'Paris', postCode: '75001', addressLine1: '1 Rue de Rivoli' }
};

const [country = 'US', ...counts] = process.argv.slice(2);
const pageCounts = counts.length ? counts.map(Number) : [pageCount()];
if (!process.env.GELATO_API_KEY) {
  console.error('GELATO_API_KEY is not set');
  process.exit(1);
}

async function quote(binding, pages) {
  const res = await fetch('https://order.gelatoapis.com/v4/orders:quote', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.GELATO_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderReferenceId: 'check-' + binding + '-' + pages,
      customerReferenceId: 'check',
      currency: process.env.GELATO_CURRENCY || 'USD',
      allowMultipleQuotes: false,
      recipient: { firstName: 'Test', lastName: 'Check', email: 'check@example.com', ...(SAMPLE[country] || SAMPLE.US) },
      products: [{ itemReferenceId: binding, productUid: productUid(binding), pageCount: pages, quantity: 1 }]
    }),
    signal: AbortSignal.timeout(20000)
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) return 'quote HTTP ' + res.status + ': ' + JSON.stringify(json).slice(0, 400);
  return (json.quotes || []).map((q) => {
    const product = (q.products || []).map((p) => p.price + ' ' + p.currency).join(', ');
    const ship = (q.shipmentMethods || [])
      .sort((a, b) => a.price - b.price)
      .slice(0, 3)
      .map((m) => m.name + ' ' + m.price + ' ' + m.currency + ' (' + m.minDeliveryDays + '-' + m.maxDeliveryDays + ' days)')
      .join('; ');
    return 'from ' + q.fulfillmentCountry + ': book ' + product + ' | shipping ' + ship;
  }).join('\n    ');
}

for (const binding of ['hardcover', 'softcover']) {
  for (const pages of pageCounts) {
    process.env.GELATO_PAGE_COUNT = String(pages);
    console.log(binding + ', pageCount ' + pages);
    try {
      const layout = coverLayout(await coverDimensions(binding));
      console.log('  cover ' + layout.width + 'x' + layout.height + ' mm, spine ' + layout.spine.width + ' mm');
    } catch (err) {
      console.log('  cover: ' + err.message);
    }
    console.log('  ' + (await quote(binding, pages)));
  }
}
