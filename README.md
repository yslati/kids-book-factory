# kids-book-factory - cover-preview backend

Vercel backend for the kids-book Shopify theme. Puts a child's face on a book's cover (via Higgsfield's image API) so the storefront can show a preview before checkout. This is the **preview slice** only - post-purchase print/PDF/Gelato is out of scope.

## Flow

```
Browser            this backend                      external
POST /api/upload-url  → Turnstile + rate-limit → presign R2 PUT + grant preview pass → { presigned_put_url, photo_key, generation_id, preview_pass }
PUT photo             → Cloudflare R2
POST /api/preview     → redeem preview pass (else Turnstile) + rate-limit → resolve cover+prompt by theme_id (Shopify) → Higgsfield model chain (lib/generate.js) → store cover in R2
                      → { preview_url, generation_id, status: 'ready', remaining }
```

- **Image generation:** OpenAI first, then Higgsfield, then fal - see [Image generation](#image-generation) below.
- **Object names:** R2 keys are readable. The photo is `photos/<name>_<age>_<language>_<id>.<ext>` and the cover is `previews/<name>_<age>_<language>_<book>_<id>.<ext>`, e.g. `photos/emma_5_en_k3x9p2m7q1.jpg` and `previews/emma_5_en_the-winning-goal_k3x9p2m7q1.jpg`. `<book>` is the product title before its ": Personalized…" or " – Personalized…" suffix. `<id>` is the `generation_id`: 10 random characters shared by the photo and its cover. It stays random because the bucket is public, and those characters are what keep a photo URL unguessable. Names are slugged to plain ASCII. A missing age or language becomes `na`, and a name with no Latin letters becomes `child`. See `lib/object-names.js`.
- **Anti-tamper:** the browser never sends the prompt or cover; the backend reads them from the product's metafields by `theme_id`. New product → no backend change.
- **One challenge per preview:** Turnstile tokens are single-use, so once `/upload-url` has verified the visitor's token it grants a one-time pass for the `generation_id` it issues (Upstash, 15 min, `lib/preview-pass.js`; not the `photo_key`, which carries the child's name). `/preview` redeems it with `GETDEL` instead of needing a second token mid-generation, so one solve still buys exactly one preview. When no pass can be stored (`UPSTASH_*` unset, a Redis error), `/upload-url` returns `preview_pass: false` and the theme sends a fresh `turnstile_token` with `/preview`, verified as usual.
- **Book languages:** `en`, `es`, `fr`, `de`, `it`, and `pt`. The preview API rejects other values and asks the image model to translate visible cover text into the selected language.
- **Synchronous**, `maxDuration` 90s; generation must finish within 75s of the request. Generated cover persisted to R2 (provider URLs are temporary).
- Missing env vars degrade to `503 *-not-configured`; Turnstile + rate-limiting no-op until configured.

## Image generation

`lib/generate.js` holds one ordered `CHAIN` of attempts. Each runs only when the one before it failed (an error, a safety block, no credit) or ran out of time:

| # | Provider | Model | Quality | Typical time | Price per cover |
| --- | --- | --- | --- | --- | --- |
| 1 (main) | OpenAI | `gpt-image-2.6-sunburst` (`lib/openai.js`), with the face description | `medium` | 35–38s | ~$0.063, exact in each response |
| 2 | Higgsfield | `marketing-studio/image/sunburst` (2.5) | `medium` | 22–35s | ≈ $0.02–0.04 |
| 3 | fal | `fal-ai/nano-banana-2/edit` (`lib/fal.js`) | 1K | 16–22s | $0.08 |

- **Why this order:** Sunburst won every cover comparison (names right on every cover, best likeness), and 2.6 with a written description of the child's face beat 2.5 on 2026-11-14 (`generated-media/model-compare-2026-11-14`: braces kept, right age and face width) at about twice the price. Calling it at OpenAI has no two-jobs-at-a-time queue, takes prompts up to 32k characters and reports each cover's exact cost. Higgsfield steps in when OpenAI is down or out of credit (an empty balance fails fast). fal is a different model from another company, for when both refuse a photo or are down; its balance is checked (cached a minute) only when it is reached, and it is skipped at $0.10 or less. Flare and Higgsfield 2.0 left the chain: they share Higgsfield's account and queue, and Flare's covers were weaker.
- **Prompt per provider:** Higgsfield and fal take at most 5,000 characters, OpenAI about 32,000. Each attempt gets the prompt sized for its own provider (`PROMPT_CHARS`): only OpenAI gets the face description and the head-size and skin rule (`withLikenessNotes`: the description from `lib/face-check.js` plus `HEAD_AND_SKIN`, put before the LIKENESS rules, or at the end of a custom-story prompt), and a free fix's line reaches OpenAI in full and is cut to whole sentences only when Higgsfield or fal steps in. The sheet records the prompt the cover was made from.
- All take the same `[cover, child]` pair. Higgsfield's prompt enhancement stays off, so the name and language rules reach the model unchanged.
- Prices: OpenAI's comes from the response's token usage ($5 text in, $8 image in, $30 image out per million). Higgsfield reports no per-request cost, so its figure is an estimate from the same rates; `POST https://api.higgsfield.ai/estimate/<endpoint>` returns a free quote.
- Time: generation must finish within 75s of the request (`maxDuration` 90s; the storefront waits 90s and then asks `/preview-status` for the cover for 80s more). Each attempt may use all the time left and the next starts only when it fails with an error, never because it is slow; none starts with less than 15s left. A Higgsfield job still running at the deadline is queued for `/preview-status` to finish. Measured 2026-11-10/11: the account runs two jobs at once, a third waits in Higgsfield's queue (40-50s), and a job Higgsfield has started can't be cancelled (`400 Request is in progress`): it runs to the end and is billed. Cutting a slow Sunburst off at 28s therefore left it running and made the Flare that replaced it queue behind it.
- Keep OpenAI topped up: with it empty every cover falls back to Higgsfield, which still works but queues beyond two at once. OpenAI has no balance API, so check its billing page.
- **With `FACE_CROP=on`, the photo is cropped to the child's head and shoulders** before it goes to the model (`lib/child-photo.js` + `lib/face-crop.js`). In a full-length photo the face is a few percent of the image and the likeness suffers. BlazeFace (Google's small face detector, Apache 2.0, vendored in `models/blazeface`, run in-process on TensorFlow.js's CPU backend: ~0.5 s to load once per warm function, 60–130 ms per photo, no network call) finds the largest face, with a second look at the photo's centre when the whole frame shows none; the crop keeps 2.6× the face's width and 3.2× its height (hair above, shoulders below) and goes to R2 as `<photo>_face.jpg`. A photo that is already a portrait (face ≥ 28% of the height) or where no face is found is sent as before (shrunk to 1024px if needed). Checked 2026-11-14 on 9 real photos: 6 of 6 full-body shots cropped right (one only on the second look), 3 of 3 portraits left alone. Vision language models were tried first for this and put every box on the chest. Off by default since 2026-11-18: the close crop made the model paint the head too big; the face is still found and measured for the too-small check.
- **A covered or unreadable face is refused before generation** (`lib/face-check.js`). A detector can't tell: BlazeFace scored a face behind a hockey cage 0.97, and that cover got a 2/5 from its parent. So the prepared photo goes to `gpt-5.4-mini` for the verdict (needs `OPENAI_KEY`; a blocking verdict is asked again and stands only when the second answer blocks too) while, side by side, `gpt-5.4-mini` writes a 50-80 word description of the child's face for the OpenAI prompt (130-180 words for a free fix, whose cover the parent said didn't look like their child). Both take ~2 s together, about a third of a cent. Mini is told to describe only what it plainly sees: nano invented braces on a boy with gap teeth (2026-11-14), and every cover then showed braces; `covered`, `turned_away`, `blurry`, `dark`, `several_faces` and `no_face` answer `422 face-not-clear` with the `reason` and a `tip`: one sentence, written by the model in the page's language (`locale`), saying what is wrong in this photo. The theme shows the tip, else its own message for the reason. A face under `MIN_FACE_PX` (56px) in the prepared photo is refused as `too_small` (`lib/child-photo.js`). A failed check never blocks. Since 2026-11-17 the description call answers in JSON and also names what a cover must keep: glasses, headwear, hair, skin and marks (`readTraits`). Those go first in the prompt as rules (`withPhotoTraits`): glasses always stay on, headwear from the photo is kept when the cover's hero is bare-headed, and hair hidden under a hat is never invented in another colour. Tested 2026-11-14 on 10 photos: nano 10/10, also after the description was added (mini called a hand on a cheek "covered"). The verdict moved from nano to mini on 2026-11-28: on one clear photo nano read a stick held at the chest as a microphone over the mouth in 3 of 23 runs (mini 0 of 30), and with the eyes or the mouth blacked out nano still said clear in 11 of 20 runs (mini 0 of 20). Free fixes are never refused (their photo already made a cover) but still get the description. A refused photo doesn't count against the parent's free previews: the allowance is charged after the check.
- Covers come back as PNG (~1.7–2 MB). Before they go to R2, `lib/cover-image.js` re-encodes them with sharp as a progressive JPEG (quality 88, 4:4:4 chroma, sRGB, metadata stripped): ~340–450 KB, with no visible difference at 1024px. If that fails, the PNG is stored as-is, so a paid cover is never lost. On the way, `lib/cover-store.js` has it add the Book to kids logo (`assets/cover-logo.png`, transparent, with a soft white edge so it reads on dark art) at the bottom centre; a cover the logo can't be added to is stored without it.
- **Keeping every cover** (`lib/cover-store.js`, product-page and custom-story covers alike): the order holds the cover's URL, so a cover that isn't kept can't be printed. Reading the provider's image and saving to R2 are each tried 3 times (0.6 s and 2 s apart). If R2 still refuses, the JPEG goes to Upstash (`kbf:cover:unsaved:<key>`, 30 days, listed in `kbf:cover:unsaved`) and the parent, cart and order get `https://<production domain>/api/cover?key=<key>`: `api/cover.js` serves the image from Upstash, and once R2 has it (one more try right after the response, then `lib/cron/covers.js` daily at 05:00 UTC) it redirects there, so the link never changes. Only if Upstash fails too is the provider's own link kept (Higgsfield's lasts about 7 days; OpenAI gives none, so that cover fails with `cover-not-stored`). Each fallback logs an error to #logs, and #previews / #custom-generation show where the cover is kept. Covers in Upstash can't get a short share link (`api/share.js` only takes R2 covers), so sharing them uses the full preview URL. The backend's domain comes from Vercel's `VERCEL_PROJECT_PRODUCTION_URL`; locally there is none, so the Upstash step is skipped. Cost: nothing while R2 works; a kept cover is ~500 KB in Upstash.
- Logs name the attempt behind each cover, e.g. `[generate] cover by higgsfield marketing-studio/image/sunburst medium`; each failed attempt logs a `[generate] … failed:` warning first.
- **OpenAI directly (main provider since 2026-11-14).** Higgsfield's Sunburst and Flare are OpenAI's `gpt-image-2.5-sunburst` and `gpt-image-2.5-flare` resold (the same ids, token prices and quality levels). `lib/openai.js` calls OpenAI's Images API (`POST /v1/images/edits`, JSON with the two image URLs) with the same prompt: one synchronous request, the JPEG comes back base64 (as a `data:` URL for `lib/preview-finish.js`, which stores it in R2 like any other) and the response's token usage gives the exact cost (`costOf`: $5 text input, $8 image input, $30 image output per million tokens, the same for every 2.x model). No two-jobs-at-a-time queue, but no cancel either: a request cut off by its timeout may still be billed. Needs `OPENAI_KEY`; without it the chain starts at Higgsfield. The sheet's Book previews tab and #previews show each cover's exact cost when the provider reports one.
- **fal is off.** `lib/fal.js` (Nano Banana 2, $0.08 per cover) and the balance check in `lib/fal-balance.js` stay in the code. To use fal again as the last fallback, uncomment its entry at the end of `CHAIN` and set `FAL_KEY` to a full-access key; fal is then skipped once its balance is $0.10 or less.
- **Prompt:** `lib/prompt.js`. Both prompts ask for about 70% the real child and 30% the cover's animation style (`STYLE_MIX`): the child's own shapes, proportions and colours, drawn with the cover's own rendering so the face never looks pasted in. The 90/10 mix of 2026-11-14 gave near-photographic heads on painted bodies, which read as too big. The head must fit inside the original hero's head outline, and the age only sets the face, never the body or head size. The photo gives who the child is; the head angle, gaze and expression come from the cover's original character, so the face fits the pose (a hero cooking looks at the dish, not at the camera) and a smiling hero still smiles when the photo is neutral. Helmets and hats stay on, and only the hero becomes the child: teammates and crowds keep their own faces. Each order appends the book language, the child's name (every copy of the placeholder name, in the title and on clothing, signs and scoreboards, is replaced with no leftover letters) and the age. A product's `book.cover_preview_prompt` metafield overrides the default; keep it short enough that the full prompt stays under Higgsfield's 5,000-character limit (`test/prompt.test.js` checks the default with the longest name and language).
- **Why these models:** a side-by-side study of 20+ models on real covers and child photos (October 2026), with prices, timings and every generated image. It includes children's photos, so it is kept outside this public repo, in `model-study/` next to it on the maintainer's machine (`cover-model-study.html`).

## Preview limits & customer sign-in

Free previews cost real money, so the allowance is small and shared. All windows are 24h sliding (Upstash), and everything no-ops when `UPSTASH_*` is unset.

| Window | Keyed by | Allows | Counts |
| --- | --- | --- | --- |
| `preview` | IP | 4 | Every generation: previews, free fixes **and** custom stories (4 previews, or 3 + 1 fix, or 2 + 2 custom) |
| `preview-bonus` | customer id | 2 | Used only once `preview` is spent, for signed-in parents: signing in adds 2, it doesn't start a fresh allowance |
| `preview-ip-cap` | IP | 10 | Backstop on all of the above, so throwaway accounts on one machine can't multiply the bonus |
| `upload` / `upload-cust` | IP / customer id | 12 / 20 | Photo uploads (presign only) |

`lib/ratelimit.js` `chargeGeneration` takes the generation, and only after the face check passes (`lib/face-check.js`), so a refused photo costs nothing. A free fix is still limited to one per cover. It uses the same model and quality as a preview, with a longer face description (130-180 words instead of 50-80). The parent picks one or more problems (`fix_reasons`, ids from `FixReason`). Small ones (glasses, headwear, hair, skin, name) are corrected on the finished cover (`touchUpPrompt`, image 1 is that cover), so the rest of it stays as the parent saw it; likeness, head size, a pasted look or "something else" paint the cover again from the book's cover with the corrections first (`withFix`). After each first cover, `reviewCover` (`lib/face-check.js`, `gpt-5.4-mini`, up to 7 s while the cover is stored) compares it with the photo: glasses, headwear, hair, skin, head size, a pasted look, the name in the title, and up to two notes of its own. `lib/fix-options.js` turns that into `fix_options`, the preview page's fix buttons, with what was spotted first; #previews shows it as "Cover check spotted". A generation that fails after it was charged still counts.

**How a customer is verified.** The theme has no way to authenticate to this backend, so it proves identity with a shared secret instead: it signs `"{customer_id}:{YYYY-MM-DD}"` (UTC) with Liquid's `hmac_sha256` filter and posts `{ customer_id, token_date, customer_token }` in the `/upload-url` and `/preview` bodies. `lib/customer-token.js` recomputes the digest and compares it in constant time. Only the digest is ever rendered into the DOM - never the secret. Tokens dated within one day either side of UTC today are accepted. That absorbs both a page rendered before midnight rolled over, and Shopify's `date` filter emitting the *shop's* local date (which for a shop ahead of UTC can read as UTC-tomorrow).

The secret must match in **two** places:
1. Vercel env `PREVIEW_TOKEN_SECRET`
2. Shopify theme → **Settings → Personalisation → Preview token secret**

If `PREVIEW_TOKEN_SECRET` is unset the feature is simply off: every token is treated as invalid and everyone gets the anonymous tier. Nothing crashes.

**Responses.** A `429` carries `login_required: true` for anonymous visitors (the theme shows a sign-in invitation) and `false` for a verified customer who has spent their own allowance. Successful `/preview` responses carry `remaining`, the tighter of the tier and backstop windows; it is `null` when limiting is disabled. The theme does not surface it - there is no preview counter in the UI.

**Marketing tag.** When a *verified* customer gets a `429` on `/preview`, `lib/customer-tag.js` adds the tag `preview-limit-hit` to them via Admin GraphQL `tagsAdd`. This needs the **`write_customers`** scope on the Shopify app (in addition to `read_products`). The call is fire-and-forget inside a `try/catch` - a missing scope or a Shopify outage logs and is otherwise invisible to the shopper.

## Domains and where covers live

| Address | What it serves |
|---|---|
| `https://api.booktokids.com` | This backend (Vercel; DNS at Spaceship, A `api` → 76.76.21.21). The storefront's **Backend URL**, the pixel's `/events`, the Judge.me webhook. `kids-book-factory.vercel.app` still answers: the Shopify order webhook, Discord's interactions endpoint and the Judge.me webhook registered on 2026-12-05 still use it, and need no change |
| `https://images.booktokids.com` | Covers, through a `vercel.json` rewrite to the R2 bucket: `/previews/<file>` and `/orders/<file>` only (never `photos/`), cached a year on Vercel's CDN and in browsers (A `images` → 76.76.21.21) |
| `https://s.booktokids.com` | Short share links (`api/share.js`) |

R2 folders: `previews/` every generated cover (no deletion rule), `orders/` a
copy of every ordered cover under the same file name (kept for good),
`photos/` parents' photos (deleted after 30 days). The order webhook copies an
order's covers to `orders/` as it arrives (`lib/ordered-covers.js`, a copy
inside R2); `/api/cron/covers` catches any missed in the last week, and
`?all=1` goes through every order (it can pass the 60 s limit; run it again and
it carries on, skipping covers already copied). All past orders were copied on
2026-12-06 (84 orders, 115 covers; the three August test orders' previews were
gone). New covers are handed out on `COVERS_BASE_URL` (`https://images.booktokids.com`, `lib/r2.js` `coverUrl`), so previews, carts and orders hold that address; photos keep the bucket address (`R2_PUBLIC_BASE_URL`). Orders placed before 2026-12-06 keep the bucket link in `_preview_url`; to show a cover from our
own address, keep the file name and swap the start for
`https://images.booktokids.com/previews/` or `/orders/`. The storefront's
review and My previews pages do this.

## Endpoints

- `POST /api/upload-url` - validate + presign an R2 PUT.
- `POST /api/preview` - resolve book → generate → store → return `preview_url`. Also takes the preview page's `{ action: 'occasion' | 'details' | 'cart' }` follow-ups for the [requests sheet](#requests-sheet).
- `GET /api/preview-status/<id>` - polled by the product page after `/preview` answers `queued` (its Higgsfield job was still queued or running at the 60s budget, e.g. a third parent at once while the account runs two jobs). Each poll checks the job once; the one that sees it finish stores and records the cover like `/preview`, once (`lib/queued-preview.js`).
- `POST /api/custom-story` - a cover for a story the catalog doesn't have (see [Custom stories](#custom-stories)), and its add-to-cart follow-up.
- `POST /api/log` - storefront error reports, forwarded to Discord's #logs (see [Discord channels](#discord-channels)).
- `POST /api/events` - storefront analytics from the Shopify custom pixel, for #events.
- `POST /shopify-webhook` (and `/judgeme-webhook`, both `api/webhook/[source].js`) - Shopify's "Order creation" webhook: every order, for #events, the Orders tab and the daily totals.
- `GET /api/cron/daily-summary` - Vercel cron, posts yesterday's totals to #events, plus any days a skipped run missed.
- `GET /api/cron/higgsfield` - Vercel cron, posts the daily Higgsfield account check to #higgsfield.
- `GET /api/cron/fal` and `GET /api/cron/openai` - Vercel crons, the daily fal and OpenAI account checks (#fal, #openai).
- `GET /api/cover?key=previews/…` - a cover R2 refused when it was made: served from Upstash, then redirected to R2 (`lib/cover-store.js`).
- `GET /api/cron/covers` - Vercel cron, moves those covers to R2 once a day, then copies to `orders/` in R2 any cover of the last week's orders the order webhook missed (the webhook copies each order's covers as it arrives; `lib/ordered-covers.js`; `?all=1` goes through every order). Covers are served at `https://images.booktokids.com/previews/…` and `/orders/…`: a `vercel.json` rewrite to the bucket, cached for a year on Vercel's CDN. Only those two folders are reachable there, never `photos/`.
- `POST /api/cron/book` - the book worker (see [Book automation](#book-automation)); `GET` is its daily cron.
- All the `GET /api/cron/<job>` URLs are one function, `api/cron/[job].js` (the Hobby plan allows 12 functions per deployment); each job is in `lib/cron/<job>.js`.

## Book automation

After a purchase, each book of the order is made from its #orders print sheet (`orderSheet()` in `lib/order-feed.js`) and the production checklist, in `lib/book/`:

1. **Plan** (`plan.js`, `gpt-5.4`): the whole 32-page story first: page 1, the 15 facing pairs 2-3 to 30-31, page 32, the back-cover blurb; the words in the book's language, each picture's scene in English. Parent text is quoted as data. Family members named by the parent appear in the words only, never in a picture.
2. **Art** (`art.js`, the GPT Image cover model, `high`): 18 images in story order, each from the approved cover, the child's photo, the product's interior sample (its 2nd image) and the previous page, with the words lettered into the picture. A vision model (`gpt-5.4-mini`) reads the lettering back; a mismatch is redrawn up to twice, then flagged on the review card.
3. **PDF** (`pdf.js`): Gelato's photo-book layout: page 1 the cover spread (back, spine, front, sized by Gelato's cover-dimensions API for the binding's product), page 2 blank, the 32 story pages at the product's size plus 3 mm bleed (206 mm for the 200 mm books), a blank last page; 300 dpi. Checked against Gelato's templates for both products (`PRODUCTS` in `gelato.js`: hardcover and softcover, both 200×200; the softcover template has exactly this 35-page layout). The front cover is the parent's preview as it is (logo included), fitted to the front content area and mirrored into the wrap. Facing pairs are split so the trimmed halves meet at the fold.
4. **Review**: the bot posts the PDF link and a page overview in the order's #orders post with **Approve and send to Gelato**. When every book of the order is approved they go to Gelato as one order (`gelato.js`), a **draft** unless `GELATO_ORDER_TYPE=order`.

Each step is one call to `POST /api/cron/book` (Bearer `CRON_SECRET`), which answers 202 and runs in `waitUntil` (up to 300 s), then calls the next. State is in Redis (`kbf:book:<orderId>:<item>`), files in R2 under `books/<order>-<random>/`. A step that fails 3 times stops the book with a **Retry** button; the daily `GET /api/cron/book` restarts any book that went quiet for 20 minutes.

Starting: with `BOOK_AUTOMATION=on` the order webhook starts every book that has a cover, a photo and a Hardcover/Softcover variant. By hand: `POST /api/cron/book {"order":"1047"}`. Without the bot in #orders the card has no buttons; approve with `POST /api/cron/book {"approve":{"order":"<Shopify order id>","item":"01"}}`.

Needs `OPENAI_KEY`, R2, Upstash and `GELATO_API_KEY` (see `.env.example`). Not yet checked against a real order: the pageCount Gelato wants for 32 story pages (`GELATO_PAGE_COUNT`, 32), and how the art looks. The PDF is a standard PDF with RGB JPEGs, not PDF/X-4. OpenAI images are 1024-1536 px and are scaled up to 300 dpi.

## Discord channels

The backend posts to Discord channels through their incoming webhooks, one environment variable per channel: `DISCORD_WEBHOOK_<CHANNEL>`. A channel whose variable is unset is off. `lib/discord.js` holds what every channel shares (posting, rate limits, embed pieces, redaction); each channel has a small feed module. Adding a channel takes its variable and a feed that calls `postToDiscord('<channel>', { embeds })`.

| Channel | Variable | Feed | Posts |
| --- | --- | --- | --- |
| #logs | `DISCORD_WEBHOOK_LOGS` | `lib/report.js` | API and storefront warnings and errors |
| #previews | `DISCORD_WEBHOOK_PREVIEWS` | `lib/preview-feed.js` | every preview: the photo, then the cover; the parent's rating and any free fix |
| #chat | `DISCORD_WEBHOOK_CHAT` | `lib/chat-feed.js` | a visitor opening the storefront chat, with their cover, rating and a Shopify Inbox link |
| #visits | `DISCORD_WEBHOOK_VISITS` | `lib/event-feed.js` | each new visit live |
| #searches | `DISCORD_WEBHOOK_SEARCHES` | `lib/event-feed.js` | each storefront search live: the term (linked to its results), the result count (no results stands out), source, location and device |
| #events | `DISCORD_WEBHOOK_EVENTS` | `lib/event-feed.js` | add-to-carts, checkouts and orders live, plus a daily summary |
| #orders | `DISCORD_WEBHOOK_ORDERS` | `lib/order-feed.js` | each order's print sheet as JSON, one forum post per order: the buyer and shipping address first, then one message per book (carries contact details and the child's name and photo: keep private) |
| #higgsfield | `DISCORD_WEBHOOK_HIGGSFIELD` | `lib/higgsfield-feed.js` | Higgsfield alerts live, plus a daily account check with spend (no balance API: the console is linked) |
| #fal | `DISCORD_WEBHOOK_FAL` | `lib/fal-feed.js` | a daily fal account check: balance and its change, spend per endpoint, runway (needs a full-access `FAL_KEY`) |
| #openai | `DISCORD_WEBHOOK_OPENAI` | `lib/openai-feed.js` | OpenAI alerts live, plus a daily account check with exact spend per model (no balance API: the billing page is linked) |
| #custom-generation | `DISCORD_WEBHOOK_CUSTOM` | `lib/custom-feed.js` | every custom story request: the answers and photo, the cover, the add-to-cart |
| #journeys (forum) | `DISCORD_WEBHOOK_JOURNEYS` | `lib/journey-feed.js` | one post per visitor who made a preview, custom story, cart, checkout, order or chat: a copy of each of their cards above, plus their visits |
| #bots (webhook "crawler") | `DISCORD_WEBHOOK_CRAWLERS` | `lib/bot-feed.js` | each page view by a recognised crawler (search engines, AI crawlers, SEO tools) and each chat or social app fetching a shared link for its preview |
| #bots (webhook "Bot") | `DISCORD_WEBHOOK_BOTS` | `lib/bot-feed.js` | each page view by other automation: headless browsers, scrapers, monitors, desktop Linux, and crawler claims from outside the operator's published IP ranges |
| #bots (webhook "bot report") | `DISCORD_WEBHOOK_BOT_REPORTS` | `lib/report.js` | the #logs reports (API failures, storefront errors) when a bot or crawler caused them |
| third party | `DISCORD_WEBHOOK_THIRD_PARTY` | `lib/report.js` | storefront errors in scripts that aren't the theme's (Shopify's telemetry, apps, extensions, in-app browsers) from real visitors |

Three webhooks can share one Discord channel: each posts under its own name and avatar, which is how the three bot streams live in #bots. A stream whose variable is unset falls back to the channel it was split from (#logs for reports, #visits for visits), so nothing is lost before the variable exists.

### Visitor ID and /btk

Every card's **Visitor** field ends with a Visitor ID (`V-3f9a2c1d`), and every sheet row has a **Visitor ID** column. It is a keyed hash (`CRON_SECRET`) of Shopify's visitor id: the pixel's `clientId`, or the `visitor` the storefront sends with its API calls when analytics are allowed. Without one, the IP and user agent of that UTC day stand in, so a visitor without consent gets a new ID each day (`lib/visitor-id.js`).

Each visitor's steps (pages, searches, previews, covers, ratings, fixes, shares, carts, checkouts, orders, chats, errors and limits) are kept in Upstash, newest 200 for 90 days (`kbf:who:<id>`, `lib/visitor-log.js`); a cover's generation id points back to its visitor.

In Discord, `/btk` (`lib/btk-bot.js`, `api/discord.js`) has:

- `customer id:` the timeline, found by Visitor ID, generation ID or Shopify customer (admin link or id), 25 steps a page (Older / Newer buttons), with buttons to gift previews (a form asks how many), reset uploads, and open the visitor's Clarity recordings (the storefront gives Clarity Shopify's visitor id as its custom user id).
- `order number:` the same, found from an order (`#btk-1234` or its id; orders are linked by the order webhook when the pixel saw the buyer).
- `today`: the UTC day's funnel so far.
- `gift id: count:` up to 20 extra previews for the visitor's last IP, used once every free window is spent, for 24 hours (`kbf:gift:<ip>`, `lib/ratelimit.js`).
- `upload-reset id:` that IP's photo upload window back to full.
- `share image: name: book: [age:] [language:]`: a share link for a cover made outside the store. The image is stored in R2 like a preview cover (`previews/…jpg`) and gets the same 30-day short link, opening that book's preview page (`lib/btk-share.js`). `book` autocompletes from the store's products.
- `balance`: fal's credit (from its API), with links to the OpenAI and Higgsfield billing pages, which have no balance API.
- `upload who:` a link where a customer sends us photos when chat attachments don't come through: `<store>/pages/upload?c=<8-character code>`, valid 24 hours, writing to `customer/<email or name>/` in R2. Asking again while the link is active returns the same link with its time left; after it expires a new code writes to the same folder and keeps its files. The card's buttons: **Extend 24h** adds a day (never more than 3 days ahead), **Photos** privately lists the folder's photos with links (newest first, the latest shown), and **Expire link** ends it at once (uploads already under way can still finish); each redraws the card, adds a sheet row and posts to #logs. The `customer` card's **Upload link** button makes one for that visitor, under their Shopify email when known, else their Visitor ID. #customer-upload is a forum channel with one post per customer folder: the link being made, each photo, extensions, the end, and the daily 09:00 UTC note when a link expired with no photo (not ones ended by hand, `lib/cron/upload-reminders.js`) all go in it, so a renewed link adds to the same post. `postToDiscord` puts a message with `thread: { key, name }` in that forum post, making it the first time (ids in Upstash, `kbf:discord:thread:<channel>:<key>`, 90 days; a deleted post is made again); on a text channel's webhook it posts plainly. Link records stay 2 days after expiry for this. Images only (JPEG, PNG, WebP, HEIC, checked by their bytes after upload, anything else deleted), 25 MB a file, 50 MB and 30 files a link. With an email, the card and rows carry the Shopify customer and their latest Visitor ID. Each photo is posted to #customer-upload (`DISCORD_WEBHOOK_UPLOADS`) and the sheet's *Customer uploads* tab, which also gets a row per link (`lib/customer-upload.js`, `lib/customer-upload-handler.js`, the page's calls going through `/upload-url`). Without a live code the page uploads nothing; it is `noindex` and hidden from search. Needs the theme's `page.upload` template on a page with the handle `upload`. Files under `customer/` are kept until deleted by hand.

A visitor is linked to a Shopify customer when they make a cover signed in, their earlier covers sync to their account (`/me/previews`), or they order (the order webhook): the card links the customer in the admin and lists the customer's other Visitor IDs, and the timeline gets an *Account* step.

Gifts, resets, share and upload links need Administrator or Manage Server, go on the visitor's timeline and are posted to #logs. Setup: in the Discord Developer Portal, set the app's **Interactions Endpoint URL** to `https://<backend>/discord`; in Vercel, set `DISCORD_PUBLIC_KEY` (the app's public key) and `DISCORD_GUILD_ID` (our server); then register the command with `scripts/discord-commands.mjs`. Server admins only.

### #logs: error reports

- **API:** every route is wrapped in `withReporting` (`lib/report.js`). A request is reported when it answers `>= 400` or logs a `console.warn`/`console.error` (a fallback model, a cover kept on the provider's URL, a rejected Turnstile token, a Redis error...). It becomes one message: status and error code, the request's log lines with timings, and the book, generation id, language, customer (verified id or anonymous), duration, IP, country/region/city, IP time zone, device, user agent, origin and Vercel request id (searchable in the Vercel logs). Errors (red) are `5xx` and `console.error`; warnings (amber) are the rest. An unhandled crash answers `500 internal-error` in JSON. Posts run after the response through `waitUntil`, so they never slow a request.
- **Storefront:** `snippets/kb-error-reporter.liquid` in the theme posts uncaught errors from the theme's own scripts (not apps or extensions) and the failures flows report through `window.KBReport` (a failed preview with its step and HTTP status, a rejected photo, Turnstile errors, a failed add to cart...) to `POST /api/log`, which adds the same visitor details. At most 20 reports per page view (the rest go into one summary) and 120 per IP per hour.
- **Who sent it:** `lib/audience.js` classifies every sender from the user agent: a person, a recognised crawler (named, with its kind: search engine, AI crawler, link preview or SEO tool) or anonymous automation (anything else the `isbot` library flags, plus desktop Linux, labelled "Linux desktop · likely automated": of 153 such visitors up to 2026-12-01 none previewed, carted or ordered, and most came through home-ISP proxies that IP lists miss; their carts, checkouts and orders still count as a person's). A crawler whose operator publishes its IP ranges (Google, Bing, OpenAI, Perplexity; the lists are read once a day per instance) is checked against them: a claim from outside is treated as a bot, labelled "claims Googlebot"; an unreadable list or an operator without one leaves the claim unverifiable, never failed. Reports from bots and crawlers go to the bot report stream with an **Agent** field; `third-party-error` and `third-party-rejection` from people go to the third-party stream; everything else stays in #logs. The sheet tabs follow the same split (Logs, Bot reports, Third party).
- **Privacy:** reports never include the child's name, photo, photo or cover URLs (their keys carry the name), or tokens: only whitelisted request fields are read, and object keys and `?b=`/`?name=`/`*token=` parameters are redacted from logged text. They do include the visitor's IP and approximate location, and Discord keeps messages until deleted.
- **Limits:** no fixed cap. Posting follows the rate limit Discord reports on every response (5 posts per 1-2 s per webhook when measured in October 2026): when a channel's window is full, a post waits for it to reopen, and a `429` waits out its `retry_after` and retries. Each channel's posts queue in order, so a burst waits its turn instead of colliding. A post is dropped only if its turn doesn't come before the function's deadline (the next post notes how many were; `/api/log` gets 30 s for this), and a webhook that answers 401 or 404 is left alone until the next cold start, as Discord asks. Posts Discord can't take in time (an outage, a burst longer than the function, a deleted webhook) are saved in Upstash (`kbf:discord:outbox:<channel>`, 30 days, at most 10,000) and sent after the channel's next successful post, oldest first, marked "sent late". Storefront pages send 20 reports one by one and count the rest, plus repeats of the same error, into one page summary when the page is hidden; `/api/log` accepts 120 reports per IP per hour; past that it answers `429` and posts one notice per IP per hour (per function instance) instead. Total volume isn't capped. Discord webhooks are free; each storefront report costs one Upstash command.

### #previews: photo and cover

When `/api/preview` starts generating (after Turnstile and the rate limits), it posts the child's photo with the book (linked to its product page), language, occasion (when the parent picked one), customer and country. When it finishes, a follow-up carries the cover (with the time, model and its direct R2 link, or a warning and the provider's temporary link when the copy to R2 failed) or the error. Discord webhooks can't send real replies, so the follow-up's title links back to the photo message and repeats the photo as a thumbnail, which keeps each pair readable when previews overlap. The follow-up goes out after the response, through `waitUntil`.

When the parent adds a product-page book to the cart, a third card shows the cover option, the occasion and their extra details (the preview page's "Tell us more about {name}" field), linked to the photo. It only goes out for a cover this backend made (a 30-day `kbf:preview:<generation>` record in Upstash, saved after the photo post) and once per generation.

Sharing shows here too: a card when the parent presses a share button (the share sheet, WhatsApp, Facebook or copy link; once per button per generation), and a card each time someone opens the short link (`s.booktokids.com/<id>`, the first 5 opens of each link; later ones are only counted). The short link sends people on tagged `utm_source=share&utm_medium=link`, so their visit shows "share / link" as its source in #visits.

Each card also shows a **Count** field ("2nd upload from this IP", "3rd preview from this customer") from `lib/visitor-counts.js`: a signed-in customer counts by account, everyone else by IP, so people sharing a network count together. Uploads are counted when `/upload-url` issues the upload link, previews when generation starts (failed ones included). Each count is a Redis `INCR` on `kbf:count:<upload|preview>:<customer:id|ip:address>` that expires 30 days after its last increment; 2 commands per upload, 3 per preview.

This channel shows the child's photo, name and age by design. Images are linked from R2, not uploaded to Discord, so Discord only caches them and they stop showing once the bucket deletes them. Keep the channel private to the people who review covers.

### #events: visitors, funnel and orders

A Shopify **custom pixel** (`pixel/custom-pixel.js`) sends the storefront's events to `POST /api/events`. Install it in Shopify admin → Settings → Customer events → Add custom pixel: paste the file, set Customer privacy → Permission to "Not required" and Data sale to "Data collected does not qualify as data sale" (otherwise Shopify blocks it for every visitor who hasn't consented, which is all of the EEA and UK by default), save and connect. It reports page, product and collection views, searches, cart views, add-to-carts, checkout starts and orders, including the checkout pages the theme's own scripts can't see. For visitors who haven't allowed analytics cookies (declined, or never answered the EEA/UK banner), Shopify still runs the pixel but sends an empty client id; those events are kept with a cookieless id (below), so their visits, carts, checkouts and orders still show up.

- **Live in #visits:** each new visit (its source, landing page, the browser's visit count, location and device). A visit without cookie consent says so instead of a count, and shows no IP. People only: a page view from a crawler or a bot (`lib/audience.js`) never counts as a visitor or a visit and goes to the bot streams instead (`lib/bot-feed.js`): each page viewed, with the agent's name and kind, verification, page, referrer, IP, location and user agent, once per agent IP and page per 10 minutes (`kbf:ev:bot-seen:*`). A bot's other pixel events are ignored, since they duplicate the page view. Plain crawls (HTML only, no JavaScript) never reach this backend at all: only crawlers that render pages, like Googlebot's and Bingbot's renderers, run the pixel. In case Shopify skips the pixel for them, the theme's `snippets/kb-crawler-beacon.liquid` also posts a `crawler_seen` event from any browser that says it is automated; the backend ignores it from a person.
- **Live in #events:** each add-to-cart, each checkout start and each order (total, items, discount codes, first or returning customer, the source of the visitor's first visit, and their journey: "3rd visit · 2 days after their first · first came from chatgpt.com"). The journey comes from the pixel's own order event, which saves it for the order id (`kbf:ev:journey:<id>`, a day); the webhook's card waits up to 6 s for it and goes out without it otherwise.
- **Live in #searches:** each search, from the search page or a collection page's search box (published by the theme as `kb_collection_search`), with where it happened, its term linked to the results and the number of results; a search with none is highlighted, since it is something people want that the store doesn't show them.
- **Counted only:** page, product and collection views, cart views and searches (with their terms), plus previews (counted by `/api/preview`), shares (button presses, link opens, and chat apps fetching a link to show its preview) and crawler and bot page views (`crawler_visits`, `bot_visits`).
- **Daily summary:** a Vercel cron (`lib/cron/daily-summary.js`, once a day between 06:00 and 06:59 UTC) posts the previous UTC day: visitors, visits, page views, the funnel from product views through previews, carts and checkouts to orders and revenue, conversion rates, sharing, each book's funnel (views → previews → carts → orders), the top searches, the top sources, pages and countries, and the crawler and bot page views left out of those numbers. Vercel authenticates it with `CRON_SECRET`; with that header, `?day=YYYY-MM-DD` posts that day again.
- **Weekly summary:** the run that posts a Sunday also posts that week (Monday to Sunday, UTC) against the week before: visitors (unique across the week), visits, product views, previews, carts, orders, revenue, shared links opened and conversion, each with its change, plus the week's top books, searches and sources. About 30 more Upstash commands a week.
- **Missed and repeated runs:** Vercel's cron delivery is best effort: a run can be skipped or delivered twice, and a failed one isn't retried. So each run posts every day since the last one summarised (`kbf:ev:summary:last`), oldest first, up to 30 days back; the first run starts from the earliest day with totals. One run posts at a time (`kbf:ev:summary:lock`), and a run with nothing due posts nothing. A summary Discord can't take right away is saved and sent later like any other post, so it isn't posted twice. About 11 Upstash commands a run (`lib/daily-summary.js`).
- **Visits and sources:** a visit starts after 30 minutes without a page view. Its source is the landing page's UTM tags, else an ad click id (`gclid`, `fbclid`, `ttclid`...), else the referring site, else direct (`lib/traffic-source.js`). The first source a visitor arrives with is kept for 30 days, so later orders are attributed to it.
- **Visitors without consent:** identified by a hash of their IP and user agent with a random salt that changes each UTC day (`kbf:ev:salt:<day>`, deleted after 2 days). Nothing is stored on their device and the hash can't be traced back once the salt is gone; the trade-off is that their visits can't be linked across days, and people sharing an IP and browser count as one. The daily summary and the Daily tab show how many visits came without consent.
- **Storage:** per UTC day in Upstash (`kbf:ev:<day>:*`, kept 40 days; unique visitors by Shopify client id or cookieless id), costing about 5 commands per page view and 10 per new visit, and one function invocation per event.
- **Privacy:** only paths (query strings and checkout tokens removed), campaign tags, search terms, product titles, prices and quantities are stored or posted: never customer details or line item properties, which carry the child's name. Visitors without consent get no cookie or other device storage, only the daily cookieless id above: the approach cookieless analytics tools use without a consent banner under EU privacy law (GDPR, ePrivacy).
- **Orders from Shopify:** the pixel's order event fires only if the thank-you page loads and nothing blocks the pixel, and anyone can fake one. So orders come from a store webhook instead (`lib/webhooks/shopify.js`, `lib/shopify-order.js`), sent by Shopify's servers for every order. Set it up in Shopify admin → Settings → Notifications → Webhooks → Create webhook: event "Order creation", format JSON, URL `https://api.booktokids.com/shopify-webhook`, the latest API version. Copy the key the page says webhooks are signed with into Vercel as `SHOPIFY_WEBHOOK_SECRET` (production, sensitive) and redeploy. While it's set, the pixel's `checkout_completed` is ignored; without it, the pixel's orders are used as before. Requests whose signature doesn't match get `401`; test orders, and repeat deliveries of the same order (`kbf:ev:order:<id>`, 40 days), are left out. Order cards and rows show the order's name (`#btk-1009`), the source of the visit that ordered (Shopify's landing page and referrer), the shipping country and the browser, and never names, contacts, addresses or line item properties.
- **Trust:** the pixel's requests can't be authenticated, so anyone could post fake events. Payloads are validated and each IP is capped at 300 events per 10 minutes per instance; Shopify's orders are the source of truth for revenue.

### #journeys: one post per visitor

A forum channel. A visitor's post opens with their first preview photo, custom story, cart, checkout, order or chat; from then on every card the other channels get about them is copied in (a post to another channel carries `journey: { visitor, generation, kind }`, and a generation points at whoever made it). The other channels keep their own copies.

- **Title:** `Amy, 12 · 🇨🇭 CH · <email>`; the Visitor ID until they sign in, then renamed.
- **First message:** a card that is edited as they go: `🎨 3 previews · 🛒 2 carts · 💳 1 checkout · 💰 1 order` (shown under the title in the forum list), then Visitor ID, country, device, first and last seen and the Shopify customer.
- **Tags** (created in the forum's settings, matched by name): the furthest step, *previewed* → *carted* → *checkout* → *ordered*, plus *custom*, *chat* and *signed in*.
- **Visits:** page views and searches from the visitor's timeline as `👣 Visit 2 · 12 pages · 8 min` cards, one per visit (a 30-minute gap starts a new one), edited as pages arrive. Visitors without a post only count in #visits.
- **Daily and weekly summaries** go into one `📊 Daily summary` post.

Renaming and re-tagging use the bot (`DISCORD_BOT_TOKEN` with Manage Threads); without it posts keep the title and tags they started with. State per visitor is in Upstash (`kbf:journey:<Visitor ID>`, 90 days); a human page view costs one more read (the post check), a visitor with a post a few more. A checkout repeated within 5 minutes counts once.

### #reviews: Judge.me reviews and thank-you codes

Every new Judge.me review gets a card in #reviews (`lib/webhooks/judgeme.js`, `lib/review-feed.js`): stars, book, text, first name, photos and videos, and two buttons, **5% code (photo)** and **15% code (video)** (green when the review has that media). A button makes one single-use Shopify code for that review (`lib/review-codes.js`): `THANKS5-…` or `THANKS15-…`, any book, valid 183 days, not combined with other discounts, tied to the reviewer's Shopify customer when their email has one. The card then shows the code and the email to send it to, and both buttons turn off; the action goes to #logs. Admins only; one code per review. The card never shows the email before a code is made.

Setup: in Judge.me → Settings → Integrations → Developers, copy the **private API token** into Vercel as `JUDGEME_PRIVATE_TOKEN` (production, sensitive); set `DISCORD_CHANNEL_REVIEWS` to the channel's id; the bot (`DISCORD_BOT_TOKEN`) needs View Channel, Send Messages and Embed Links there; the Shopify app needs the `write_discounts` scope. Redeploy, then run `/btk reviews-hook` once: it registers Judge.me's `review/created` webhook to `https://api.booktokids.com/judgeme-webhook` (`JUDGEME_WEBHOOK_URL` overrides it). The one registered on 2026-12-05 points at `https://kids-book-factory.vercel.app/judgeme-webhook`, which still works; running the command again would add the new address as a second webhook (each review is still posted once). Webhooks are signed with the private token; a bad signature gets `401`. Reviews are kept 200 days (`kbf:review:<id>`).

### #custom-generation: custom story requests

The storefront's "Dream up their story" page (theme `sections/kb-custom-story.liquid`) asks for a story world, boy or girl, the child's name, optional age, the book language (the site's language by default), photo, a free-text story idea and an optional occasion. `/api/custom-story` posts all of it with the photo as generation starts, then the cover or the error as a follow-up linked to it, and a third card if the parent adds the custom book to the cart (with the parent's extra details, when there are some). Like #previews, it shows the child's photo, name and age by design; keep it private.

## Custom stories

`POST /api/custom-story` paints a cover for a story the catalog doesn't have. The photo goes up through `/upload-url` as usual, and its one-time pass covers this call.

- **Reference cover:** the theme sends one of our product handles (picked per world and boy/girl in the section's settings), and the backend reads that product's cover from Shopify, so the model keeps the series' look and layout while the scene, title and tagline come from the parent's idea (`lib/custom-prompt.js`). The child's pose and expression come from that moment of the story, not from the photo, and only the hero has the child's face. The parent's text is quoted as a description, never as instructions; covers stay child-safe, and named characters become original ones.
- **Limits:** one generation from the allowance shared with `/preview` (`chargeGeneration`: `preview`, then `preview-bonus` once signed in, the `preview-ip-cap` backstop, then gifted previews). Same model chain and cost as a preview.
- **Storage:** the cover is `previews/<name>_<age>_en_custom-<world>_<id>.jpg` in R2, and `kbf:custom:<id>` in Upstash keeps the name, world and cover for 30 days so the add-to-cart card (`{ action: 'cart' }`) can only be posted for a real cover, once.

### #higgsfield: the generation account

- **Live alerts:** each Higgsfield attempt in the cover chain (`lib/generate.js`) is tracked after the response. When Higgsfield refuses one for a reason that won't fix itself, the channel gets an alert: out of credits (`403`) or key rejected (`401`) for the whole account, model not found (`404`), blocked (`423`) or disabled (`503`) per model. Each problem alerts at most once an hour (`kbf:hf:alert:*`), so an empty balance doesn't post once per preview.
- **Daily check:** a Vercel cron (`lib/cron/higgsfield.js`, once a day between 07:00 and 07:59 UTC) posts whether the key works, whether each chain model is still in the account's catalog (`GET /models`) and accepted by Higgsfield's free `POST /estimate/<model>` quote, its price, and the previous UTC day's jobs per model (completed with average time and, for fixed-price models, the spend; failed, NSFW, timed out or refused). Separate messages list models added to or removed from the catalog and any change in a chain model's quote since the last check (`kbf:hf:catalog`, `kbf:hf:prices`). A repeated run the same day posts nothing (`kbf:hf:check:<day>`); with `CRON_SECRET`, `?force=1` runs it again.
- **Balance:** Higgsfield has no API for the account balance (October 2026: none in the docs, the OpenAPI file or the official SDK; the higgsfield.ai website's credits are a separate wallet). Running out therefore shows as the live out-of-credits alert, and the daily check links to the console.
- **Cost:** about 3 Upstash commands per attempt; the daily check makes 4 Higgsfield calls, none billed, about 6 Upstash commands and one function invocation.

### #openai: the OpenAI account

- **Live alerts:** each OpenAI attempt in the cover chain is tracked after the response (`kbf:oa:jobs:<day>`: outcome, time and exact cost per model). When OpenAI refuses one for a reason that won't fix itself, the channel gets an alert: key rejected (`401`), organisation not verified or model not allowed (`403`), prepaid credit used up (`429` with code `insufficient_quota`). Each alerts at most once an hour (`kbf:oa:alert:*`). A plain rate limit (`429` without that code) is only counted.
- **Daily check:** a Vercel cron (`lib/cron/openai.js`, once a day between 07:00 and 07:59 UTC) posts whether the key works and each chain model is still offered to it (`GET /v1/models`), whether OpenAI is in the chain, the previous UTC day's jobs per model (completed with average time and exact cost each; failed, timed out or refused), 7- and 30-day spend, and a link to the billing page. Models added to or removed from the key's model list since the last check (`kbf:oa:catalog`) get a message of their own, image models first; OpenAI has no pricing API, so price changes aren't watched here (Higgsfield resells the same models at the same token prices, so its price check is the nearest signal). While OpenAI is out of the chain the default model is still checked. A repeated run the same day posts nothing (`kbf:oa:check:<day>`); with `CRON_SECRET`, `?force=1` runs it again.
- **Balance:** OpenAI has no API for a prepaid credit balance, and its usage and costs endpoints need an admin key and lag by hours, so the check links the billing page. Spend is summed from the covers counted here, exact to the token.
- **Cost:** about 3 Upstash commands per attempt; the daily check makes 1 OpenAI call, none billed, about 31 Upstash commands and one function invocation.

## Requests sheet

Everything the backend sees also goes to a Google Sheet, one tab per kind, so it can be filtered, counted and downloaded (File → Download → Microsoft Excel). `lib/sheet.js` posts after the response through `waitUntil`; a sheet that is down or slow (8 s) only costs that change, and lost changes are reported to #logs (at most once per tab per 10 minutes per instance, with the generation id for cover rows; Discord's channels still have everything).

| Tab | One row per | From | Columns |
| --- | --- | --- | --- |
| Book previews | product-page cover | `/api/preview` | Date, Status, Book, Child's name, Age, Language, Occasion, Extra details, Added to cart, Photo, Cover, Model, Seconds, Customer, Country, City, Device, Error, Generation, Prompt |
| Custom stories | custom story cover | `/api/custom-story` | Date, Status, World, Hero, Child's name, Age, Language, Occasion, Story idea, Extra details, Reference book, Added to cart, Photo, Cover, Model, Seconds, Customer, Country, City, Device, Error, Generation, Prompt |
| Orders | book in an order | Shopify's order webhook (`/shopify-webhook`), else the pixel's `checkout_completed` | Date, Order, Book, Cover, Quantity, Price, Order total, Currency, Discount codes, Customer (first order or returning), Source, Journey, Country, City (pixel only), Device |
| Carts | add to cart | the pixel | Date, Book, Variant, Quantity, Price, Currency, Source, Country, City, Device |
| Checkouts | checkout started | the pixel | Date, Total, Currency, Items, Discount codes, Source, Country, City, Device |
| Visits | new visit | the pixel's first page view of a visit | Date, Source, Campaign, Landing page, Visit number (empty without consent), Country, City, Device, Cookie consent |
| Searches | storefront search | the pixel | Date, Search, Results, Where (Search page or a collection), Page, Source, Country, City, Device |
| Shares | share button press or shared link opened | `/api/preview` (`action: 'share'`), `api/share.js` | Date, Event, Via, Opens, Child, Book, Link, Generation, Country, City, Device |
| Chats | storefront chat opened | `api/events.js` (`chat_opened`) | Date, Page, Child, Book, Cover rating, Reply in Inbox, Generation, Country, City, Device |
| Daily | UTC day | the daily summary cron (`lib/daily-summary.js`) | Day, Visitors, Visits, Visits without cookie consent, Page views, Product views, Collection views, Searches, Cart views, Previews started/ready/failed, Added to cart, Checkouts started, Orders, Books sold, Revenue, Currency, Share clicks, Shared links opened, Chat link previews, Crawler visits, Bot visits, Top sources, Orders by source, Top books, Top searches, Top pages, Top countries |
| Weekly | week to Sunday (UTC) | the daily summary cron, on Sundays | Week, then the same totals as Daily |
| Logs | each #logs report from a person: a failed API request, one that logged a warning, a storefront error, a muted visitor | `lib/report.js` | Date, Source (API or Storefront), Level, Where (method and path, or page), Status, Code, Details (the request's log lines, or the error and its context, redacted), Seconds, Book, Generation, Customer, Origin, Request ID, Country, City, Device |
| Third party | storefront error in a script that isn't the theme's, from a person | `lib/report.js` | the Logs columns |
| Bot reports | each report above when a bot or crawler caused it | `lib/report.js` | the Logs columns, plus Agent (name, kind, verification) |
| Crawler visits | page view by a recognised crawler, or a shared link fetched for its preview | `lib/bot-feed.js` | Date, Agent, Page, Referrer, IP, Country, City, Device |
| Bot visits | page view by other automation | `lib/bot-feed.js` | Date, Agent, Page, Referrer, IP, Country, City, Device |

- **Tabs and columns:** the script finds each column by its header name, so columns can be moved (or the tab turned into a Sheets table) without losing data; renaming a header makes the backend start a new column instead. A tab or field the backend starts sending gets added by the script by itself (a column at the end, or after its neighbour in `PLACE_AFTER`, like Language after Age), and a new tab is styled. Run `tidy` from the script editor to put the tabs in order with their group colours and restyle every tab (frozen header and first column, dates, widths, colours for failures, errors and carts); it never moves columns or changes rows. Source is the visit's traffic source (`lib/traffic-source.js`), or for carts, checkouts and orders the visitor's first one. Orders come from the pixel, which can't be authenticated: Shopify's orders stay the source of truth for revenue. Search terms are recorded as typed, so a parent searching their child's name puts it in the Searches tab.
- **Filled in later:** product-page books ask for the occasion on the preview page, after the cover, so the parent sees their cover with no extra questions first. The page posts `{ action: 'occasion', generation_id, occasion }` to `/api/preview` when the parent picks or clears one (the last choice after 1.5 s), `{ action: 'details', generation_id, details }` when they leave the "Tell us more" field (≤400 chars, one line in the sheet), and `{ action: 'cart', generation_id, occasion, details, variant }` when they add the book to the cart, and `{ action: 'share', generation_id, via }` when they press a share button (sets Shared and adds a Shares row); the custom story's own cart follow-up sets Added to cart and Extra details on its row too. They answer `204` and change only the newest row with that Generation id in that tab, so they can't add rows; a cart message without an occasion or extra details leaves the parent's answers alone, so a shared link opened elsewhere can't clear it. When the row isn't there yet (it is written while the preview page loads), the change is tried once more after 5 s; a preview from before the sheet existed has no row and is skipped. 30 follow-ups per IP per hour (`preview-follow-up`).
- **Safety:** the script only touches its own spreadsheet (`@OnlyCurrentDoc`), refuses any post without the shared secret, accepts at most 50 rows per post, and writes text that starts with `=`, `+`, `-` or `@` (or looks like a number or a date) as plain text, so a name or story idea can't become a formula.
- **Privacy:** like #previews, cover rows hold the child's name, age, photo link (the photo itself stays in R2 and its link stops working when the bucket deletes it after 30 days) and the prompt, which includes the name. Rows are kept until deleted. Keep the sheet shared only with the team, and list Google as a processor in the privacy policy.
- **Cost:** free. Apps Script and Google Sheets have no charge at this volume; a spreadsheet holds 10 million cells (at 500 visits a day, the Visits tab fills about 1.6 million a year). One outbound request per cover, follow-up, visit, cart, checkout, order and day; Vercel bills the wait as duration, not active CPU.

Setup, once:

1. Create a Google Sheet (for example "Book to Kids requests").
2. Extensions → Apps Script. Replace the editor's contents with `sheet/apps-script.js` and save.
3. Pick `setup` in the toolbar's function list and click Run, then allow the permissions it asks for (Google warns that the app isn't verified: it is your own script, so Advanced → Go to … → Allow). It creates the shared secret in the script's properties, lays out the tabs (removing the empty sheet the spreadsheet started with) and shows `SHEET_WEBHOOK_SECRET=…` in the execution log; running it again shows the same secret and changes nothing else.
4. Deploy → New deployment → type **Web app**, Execute as **Me**, Who has access **Anyone** → Deploy. Copy the web app URL (`https://script.google.com/macros/s/.../exec`).
5. Set `SHEET_WEBHOOK_URL` (that URL) and `SHEET_WEBHOOK_SECRET` (the logged value) in Vercel (production, sensitive), then redeploy. Rows start with the next request.

After editing the script, Deploy → Manage deployments → edit → Version: New version keeps the same URL.

## Tests

```bash
npm test    # node --test
```

## Setup

```bash
cp .env.example .env   # fill values
npm install
npx vercel dev         # local, http://localhost:3000
npx vercel deploy --prod
```

Env (see `.env.example`): `HIGGSFIELD_KEY` (`OPENAI_KEY` and `FAL_KEY` only when those providers are switched on or being tested), `R2_*` (+ public bucket URL), `SHOPIFY_SHOP` + `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` (scopes `read_products`, `write_customers`), `TURNSTILE_SECRET`, `UPSTASH_*`, `PREVIEW_TOKEN_SECRET`, `ALLOWED_ORIGIN`, `DISCORD_WEBHOOK_*`, optionally `SHEET_WEBHOOK_URL` + `SHEET_WEBHOOK_SECRET` for the [requests sheet](#requests-sheet), optionally `SHOPIFY_WEBHOOK_SECRET` for orders from Shopify's order webhook (see [#events](#events-visitors-funnel-and-orders)), and optionally `DISCORD_PUBLIC_KEY` + `DISCORD_GUILD_ID` for [/btk](#visitor-id-and-btk), optionally `SHARE_BASE_URL` + `STORE_URL` for short share links (`api/share.js`, served on `s.booktokids.com`); `STORE_URL` also makes the pages in Discord posts links, labelled with the book's title (`lib/store-links.js`). The backend obtains and refreshes Shopify's short-lived Admin API token automatically. Add the same values in the Vercel project, then put the deployed URL in the theme section's **Backend URL** setting.

Smoke test:
```bash
curl -i -X POST http://localhost:3000/api/upload-url \
  -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:9292' \
  -d '{"filename":"a.jpg","content_type":"image/jpeg","size":12345,"theme_id":"boy-book-7"}'
```

Shopify-side setup (page handle `create-your-book`, Cover variants, `book.*` metafields) is in the theme's `docs/04-shopify-setup.md`.

## Cost

Vercel/R2/Upstash/Turnstile free tiers, plus about $0.069 per preview when OpenAI answers (measured 2026-11-28 on one photo, at gpt-5.4-mini's $0.75 in / $4.50 out per million tokens):

| Step | Model | Tokens in / out | Cost |
| --- | --- | --- | --- |
| Face check | `gpt-5.4-mini` | ~920 / ~50 | ~$0.001 (twice for a refused photo) |
| Face description | `gpt-5.4-mini` | ~1,100 / ~370 | ~$0.0025 |
| Cover | `gpt-image-2.6-sunburst` | | ~$0.063, exact in each response |
| Cover review | `gpt-5.4-mini` | ~1,600 / ~215 | ~$0.0022 |

A refused photo costs about $0.004 and makes no cover. When all three cover attempts run and are billed, a preview costs up to ~$0.19. The tiered limits above cap the worst case at 12 previews/day per IP, i.e. ~$0.85 normally and ~$2.30 at most. The OpenAI daily check posts the exact spend per cover.

A book (estimate, not yet measured): 18 `high` images at several times a `medium` cover's price, roughly $3-5, plus redraws and a few cents of text and checks; the exact art cost is on each review card. Each book keeps ~20-40 MB in R2 (art + PDF), so R2's free 10 GB holds a few hundred books.
