// GET /api/cron/<job>
// Every Vercel cron (vercel.json), the book worker and the book review
// page (lib/book/review.js, its own signed links) in one function: the Hobby
// plan allows 12 functions per deployment. Each cron job lives in
// lib/cron/<job>.js and checks CRON_SECRET itself.

import { withReporting } from '../../lib/report.js';
import { handler as book } from '../../lib/cron/book.js';
import { handler as covers } from '../../lib/cron/covers.js';
import { handler as dailySummary } from '../../lib/cron/daily-summary.js';
import { handler as fal } from '../../lib/cron/fal.js';
import { handler as hardcoverOffer } from '../../lib/cron/hardcover-offer.js';
import { handler as higgsfield } from '../../lib/cron/higgsfield.js';
import { handler as openai } from '../../lib/cron/openai.js';
import { handler as orderTags } from '../../lib/cron/order-tags.js';
import { handler as review } from '../../lib/book/review.js';
import { handler as uploadReminders } from '../../lib/cron/upload-reminders.js';

const JOBS = { book, covers, 'daily-summary': dailySummary, fal, 'hardcover-offer': hardcoverOffer, higgsfield, openai, 'order-tags': orderTags, review, 'upload-reminders': uploadReminders };

export default withReporting(async (req, res) => {
  const job = JOBS[String((req.query && req.query.job) || '')];
  if (!job) return res.status(404).json({ error: 'unknown-job' });
  return job(req, res);
});
