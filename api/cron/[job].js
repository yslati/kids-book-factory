// GET /api/cron/<job>
// The daily Vercel cron (vercel.json), the book worker, the second book offer's
// sync link and the book review page (lib/book/review.js, its own signed links)
// in one function: the Hobby plan allows 12 functions per deployment. The
// daily cron and the book worker check CRON_SECRET themselves.

import { withReporting } from '../../lib/report.js';
import { handler as book } from '../../lib/cron/book.js';
import { handler as daily } from '../../lib/cron/daily.js';
import { handler as hardcoverOffer } from '../../lib/cron/hardcover-offer.js';
import { handler as review } from '../../lib/book/review.js';

const JOBS = { book, daily, 'hardcover-offer': hardcoverOffer, review };

export default withReporting(async (req, res) => {
  const job = JOBS[String((req.query && req.query.job) || '')];
  if (!job) return res.status(404).json({ error: 'unknown-job' });
  return job(req, res);
});
