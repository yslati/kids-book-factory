// GET /api/cron/<job>
// Every daily Vercel cron (vercel.json), the book worker and the book review
// page (lib/book/review.js, its own signed links) in one function: the Hobby
// plan allows 12 functions per deployment. Each cron job lives in
// lib/cron/<job>.js and checks CRON_SECRET itself.

import { withReporting } from '../../lib/report.js';
import { handler as book } from '../../lib/cron/book.js';
import { handler as covers } from '../../lib/cron/covers.js';
import { handler as daily } from '../../lib/cron/daily.js';
import { handler as hardcoverOffer } from '../../lib/cron/hardcover-offer.js';
import { handler as review } from '../../lib/book/review.js';

const JOBS = { book, covers, daily, 'hardcover-offer': hardcoverOffer, review };

export default withReporting(async (req, res) => {
  const job = JOBS[String((req.query && req.query.job) || '')];
  if (!job) return res.status(404).json({ error: 'unknown-job' });
  return job(req, res);
});
