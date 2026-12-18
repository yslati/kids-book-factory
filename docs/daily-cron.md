# The daily cron

The backend has one Vercel cron: `GET /api/cron/daily`, every day at 06:00 UTC
(`vercel.json`). It runs every job below. The list is `JOBS` in
`lib/cron/daily.js`; a test fails when a job has no section here.

| Job | In one line | Normally done by |
| --- | --- | --- |
| [`summary`](#summary) | Yesterday's storefront totals to #events | only here |
| [`higgsfield`](#higgsfield) | Higgsfield account check to #higgsfield | only here |
| [`fal`](#fal) | fal account check to #fal | only here |
| [`openai`](#openai) | OpenAI account check to #openai | only here |
| [`books`](#books) | Restarts a book that has no next step queued | QStash, step after step |
| [`tracking`](#tracking) | Gelato tracking missing in Shopify | the Gelato webhook |
| [`hardcover-offer`](#hardcover-offer) | Second hardcover discounts match the theme | Shopify webhooks |
| [`covers`](#covers) | Covers missing in R2 | the preview and the order webhook |

The first four are the daily reports. The last four are safety nets: on a
normal day they find nothing to do.

## How a run works

- **Side by side, Shopify in turn.** Jobs that don't depend on each other run at
  the same time. The ones marked `shopify` run one after another, because they
  share Shopify's Admin API rate limit and a refused call isn't retried. (`summary`
  reads the book titles once too: one small query, and it does without them.)
- **Each on its own.** A job that fails doesn't stop the others.
- **A time limit.** A job is given up on after 90 s (`LIMIT_MS`), so a service
  that hangs can't use up the run. The three Shopify jobs at their limit still
  fit in the function's 300 s.
- **Safe to repeat.** Vercel can deliver a cron twice. Every job either keeps a
  mark in Redis or only changes what differs.
- **A missed day catches up.** Vercel can also skip a run and doesn't retry a
  failed one. The summary posts every day it still owes; the safety nets look at
  what is missing now, not at what happened today. Only an account check is lost
  for that day.

## Seeing what a run did

- **Failures:** the run answers `500` and #logs gets one report with a
  `[daily] <job> failed: …` line per failed job.
- **Every run:** the response, also in Vercel's logs as `[daily] {…}`, holds each
  job's result and its time in `ms`. `error` means it failed, `skipped` that it
  had already run.

## Running it by hand

Every call needs the cron secret:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" "https://api.booktokids.com/api/cron/daily?only=tracking"
```

| Parameter | Effect |
| --- | --- |
| `?only=covers,tracking` | Runs just those jobs; an unknown name answers `400` with the list |
| `?force=1` | Repeats an account check already done today |
| `?all=1` | `covers` goes over every order instead of the last week's |
| `?day=YYYY-MM-DD` | Only posts that day's storefront totals again |

## The jobs

### `summary`

- **Does:** posts the previous UTC day to #events: visitors, funnel, orders,
  revenue, top books, searches and sources. Adds a row to the requests sheet's
  Daily tab. After a Sunday it also posts the week against the week before.
- **Code:** `lib/daily-summary.js`, `lib/event-feed.js`, `lib/event-stats.js`.
- **Repeat or missed run:** posts each day since the last one posted
  (`kbf:ev:summary:last`), up to 30 days back, so nothing is posted twice or lost.
- **If it fails:** `?only=summary`. To post one day again: `?day=YYYY-MM-DD`.

### `higgsfield`

- **Does:** posts to #higgsfield whether the key works, whether each model in the
  cover chain is still offered and its price, yesterday's jobs per model and the
  spend. Says so when a price or the model list changed since the last check.
- **Code:** `lib/higgsfield-feed.js`. Its calls are free (price quotes, no images).
- **Repeat:** once per UTC day (`kbf:hf:check:<day>`).
- **If it fails:** `?only=higgsfield&force=1` (the day is already marked as done).

### `fal`

- **Does:** posts to #fal whether the key works, the balance and how long it lasts
  at the recent pace, and the spend of yesterday, 7 and 30 days.
- **Code:** `lib/fal-feed.js`, `lib/fal-balance.js`. Its calls are free.
- **Repeat:** once per UTC day (`kbf:fal:check:<day>`).
- **If it fails:** `?only=fal&force=1`.

### `openai`

- **Does:** posts to #openai whether the key works and still has each cover model,
  yesterday's jobs with their exact cost, and the spend of 7 and 30 days. Says so
  when a model was added or removed. OpenAI has no balance API, so it links the
  billing page.
- **Code:** `lib/openai-feed.js`. Its one call is free.
- **Repeat:** once per UTC day (`kbf:oa:check:<day>`).
- **If it fails:** `?only=openai&force=1`.

### `books`

- **Does:** queues the next step of any book still being made that has been quiet
  for 20 minutes.
- **Why:** each step queues the next one through QStash, which also retries a step
  that crashed. A book is only left behind when the queueing itself failed.
- **Code:** `resumeStalled` in `lib/book/job.js`; books in progress are listed in
  `kbf:books`.
- **Repeat:** a book already on a step is left alone (its lock).
- **Cost:** one Redis read when nothing is stuck. A restarted book goes on where it
  stopped, so finished pages aren't paid for again.

### `tracking`

- **Does:** asks Gelato which orders still without tracking have shipped, all in
  one request (100 orders each). Only the shipped ones are then read in full, and
  their tracking is added to the Shopify order, which emails the customer.
- **Why:** the Gelato webhook does this as soon as an order ships; this catches one
  that never arrived.
- **Code:** `syncUntracked` in `lib/book/job.js`, `orderStatuses` in
  `lib/book/gelato.js`.
- **Repeat:** an order leaves the list (`kbf:gelato:untracked`) once its tracking is
  in, so a customer is emailed once. An order is dropped after 30 days, such as a
  draft never submitted.
- **If it fails:** `?only=tracking`. An order that couldn't be updated stays on the
  list.

### `hardcover-offer`

- **Does:** makes Shopify's automatic "second hardcover" discounts match the
  theme's Second book offer settings and the current books: creates, updates,
  activates or deactivates them, only where something differs.
- **Why:** Shopify's webhooks run the same sync when a product or the theme changes,
  and so does the sync link in the theme settings (`/offer-sync`). This catches a
  missed webhook.
- **Code:** `lib/hardcover-offer.js`.
- **Repeat:** one sync at a time; with nothing changed it only reads.
- **If it fails:** `?only=hardcover-offer`, or open the sync link.

### `covers`

- **Does:** two things. Moves covers R2 refused when they were made from Redis to
  R2, then copies the covers of the last week's orders to `orders/` when they
  aren't there.
- **Why:** an ordered cover is needed for printing. It is normally stored at once and
  copied by the order webhook.
- **Code:** `lib/cover-store.js`, `lib/ordered-covers.js`.
- **Repeat:** covers already in place are skipped.
- **If it fails:** `?only=covers`. A cover waits in Redis for 30 days. `?all=1` can
  pass the time limit; run it again and it carries on.

## Adding a job

1. Add it to `JOBS` in `lib/cron/daily.js`: `run({ redis, force, all })` resolves
   what it did, or throws. Set `shopify: true` if it calls Shopify's Admin API
   (with a fourth one, lower `LIMIT_MS` so they still fit in 300 s).
2. Make it safe to run twice, and cheap when there is nothing to do.
3. Describe it here, in the table and in a section of its own.

Don't add a second cron to `vercel.json` unless the job must run at another time
or more than once a day.

## Vercel usage

One run replaces eight crons. Measured on 7-18 December 2026, those took about
46 s of function time, 2.4 s of CPU and 0.025 GB-hours a day together: roughly
1 cent a month. Side by side, a run should last about as long as its slowest
part, the Shopify jobs in turn (10-15 s). Waiting on other services costs memory
time but no CPU, so keep jobs short rather than many.
