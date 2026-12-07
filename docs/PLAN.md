# MealDeal v3 — Receipt import

## Why this plan

v2 shipped Pantry: tracked items, their price history normalized to a unit price, and a verdict on
whether a price is worth acting on. What it does not solve is getting prices **in**. Every
observation today is typed by hand or read off a product URL, and hand entry is the step that
quietly stops after a few weeks — at which point the verdicts go stale and the feature dies with
them.

A grocery receipt already holds every price paid on a trip, with the store and the date. v3 turns a
photo of one into price entries: an **OCR engine** reads the photo into text, the **existing LLM**
turns that text into structured lines, the app **matches** each line to a pantry item, and you
**review and confirm** before anything is stored. This was follow-up F3 in v2 — "the
highest-leverage data-entry win, and the largest".

The hard part is not reading the receipt. It is knowing that `KS PPR TWL  19.99` is *your*
"Kirkland paper towels", and which pack it was: receipts rarely print sizes, and without a size
there is no unit price to compare. So the design centres on **learned receipt names** and a review
screen that gets faster with every receipt from the same store.

Deliberately out of scope: the shelf-side question ("Gain is $11.99 for 92 oz at Target — is that
cheaper than the Tide I usually buy?"). It needs comparison across brands and a
check-without-saving flow, and is follow-up F8.

## Earlier plans

### v2 status — delivered

Pantry price tracking, and coupon newsletter ingestion **paused** behind `COUPON_INGEST_ENABLED`
(default `false`) with the app saying so. Slices 1–10 are merged: the pause flag and `appConfig`,
the Pantry-first tab shell, `common/units.ts`, the `pantry_items` / `price_entries` tables, the
`pantryItem` and `priceEntry` entities, the `priceInsight` verdict engine, the Pantry web views,
the provider clients moved behind ports in `third-party/`, and the URL importer.

### v1 status — delivered

Features 1–12 are merged: the `couponType` taxonomy, merchant geocoding, the `store` and
`newsletter` slices, near-me, ingest-time classification, HTML→Markdown preprocessing and the
folder-backed email source. Switched off at the entrypoint by the v2 pause and kept green.

### v2 decisions still in force

The code cites these as "docs/PLAN.md decision N", so the numbers are stable. (v2 listed 2 and 3 in
the opposite order to the code and commit history that cite them; this is the order they are
cited in.)

1. **Categories reuse `coupon_types`.** A pantry item's category FKs the existing seeded taxonomy
   rather than a parallel table, exposed as `PantryItem.category: CouponType!` — an odd type name
   accepted over a risky app-wide rename (F5). A coupon and a pantry item speak one vocabulary,
   which is what makes F2 nearly free.
2. **`unitPrice` is denormalized on write, in canonical base units.** Every `price_entries` row
   stores `unit_price` already normalized (per ounce / fluid ounce / count / square foot), so
   differently-sized packs compare as plain numbers and "is this a good deal" is an aggregate over
   one indexed column. Display unit is resolved at read time from the item's `unit_price_unit`.
3. **`common/units.ts` holds enums *and* conversion math.** `Unit` is consumed by two slices, the
   Drizzle schema, the Pothos enum and the insight feature, and a conversion table is not a type —
   the same standing as `common/errors.ts`. US customary units only, so every factor is an exact
   integer.

## Architecture fit

```
photo(s) ──upload──▶ receipt                                       UPLOADED
                       │  background, one receipt at a time
                       ▼
   OCR service (own container, LAN) ──▶ printed lines             OCR_DONE   (text + engine saved)
                       ▼
   existing LLM (JsonChatCompletion) ──▶ structured lines         PARSED
                       ▼
   learned names, then LLM suggestion ──▶ matched lines           READY
                       ▼
   review screen ──confirm──▶ price_entries (RECEIPT) + learned names     CONFIRMED
```

Every slice is the copy-the-`deal`-entity pattern from `AGENTS.md`:

```
entities/receipt/            receipts, their photos and their lines
entities/receiptAlias/       learned receipt names: (store, match key) → item + pack size, or ignore
features/receiptParser/      OCR text → structured receipt (prompt + Zod schema, existing LLM port)
features/receiptImport/      the pipeline: stages, retries, matching, confirm
third-party/paddleocr/       adapter (transport) + service (rebuild printed lines from boxes)
third-party/fileSystem/      receipt photos as files under RECEIPTS_DIR, behind the receipt slice's port
```

### Decisions a reviewer should check first

Numbered after v2's so "decision N" stays unique across the doc.

4. **Two stages: an OCR engine, then the LLM** — rather than one vision-language model reading the
   photo straight to JSON. The OCR text is stored, so a parse that goes wrong, or a better prompt
   later, re-runs on text without redoing the OCR; each stage is swapped and tested on its own; and
   the LLM stays text-only (the deployed llama-server has no vision projector loaded). The cost is
   **layout**: a receipt prints the name on the left and the price on the right, and an engine that
   emits columns separately loses the pairing. The OCR adapter's service therefore rebuilds printed
   lines from bounding boxes before anything reaches the LLM, and slice 0 tests exactly that.
5. **Learned receipt names are per store, keyed on the item number when one is printed, and carry
   the pack size.** `KS PPR TWL` means something at Costco and nothing at Aldi, and one product
   prints differently at each chain. OCR text is not a stable key either: slice 0's first receipt
   read the same product as `Org Black Beans` on one row and `0rg Black Beans` on the next, while
   the store's item number printed beside it (`717662`) read identically both times. So a learned
   name maps (merchant, **match key**) — the item number when the row has one, otherwise the
   printed text with OCR look-alikes folded (`0`/`O`, `1`/`l`) — to a pantry item **and** a pack
   size: receipts rarely print sizes, and the pack bought at Costco is not the one bought at Harris
   Teeter. It can also map to *ignore*, so bag fees and things you never track stop appearing.
6. **Nothing becomes a price until you confirm.** Matching only suggests: an LLM suggestion is never
   auto-confirmed, and even a learned-name match is shown for review. The same stance as the URL
   importer's draft — a wrong price silently in the history is worse than one more tap.
7. **The pipeline is staged and resumable.** Each stage writes its output and the receipt's status
   before the next starts; a failure records which stage failed, and a retry restarts there.
   Receipts are processed one at a time in-process, like the ingest pass, and a restart resumes
   receipts left mid-pipeline. Confirm is idempotent per line — each line records the price entry it
   created — so a confirm that fails half-way re-runs without duplicates, and no transaction across
   slices is needed.
8. **Photos are kept, and never enter the repo.** They live on the data volume beside the database,
   so a better OCR engine can re-read old receipts (F12). Receipts print membership numbers and card
   digits and this repo is public: test fixtures are **redacted OCR text**, never photos.

## Stores in scope

Costco, Aldi, Food Lion and Harris Teeter. What to expect — to be confirmed by slice 0, not assumed:

- **Costco** — abbreviated names next to item numbers; instant savings on their own line with a
  trailing minus; long receipts that take several photos.
- **Aldi** — confirmed on one receipt: a 6-digit item number before every name; short abbreviated
  names (`Worcst/Steak Sauce`, `Maple Brbn Bcn Sld`), mostly Aldi's own brands; a repeated item as
  repeated rows rather than `2 @`; weighed produce as gross / tare / net rows under the item
  (`(N) 1.63 lb x 0.58/lb`); a tax letter per row (`FB`, `FE`) whose rates print at the bottom; and
  the help URL names the store even when the photo cuts off the header.
- **Food Lion** (MVP card) and **Harris Teeter** (VIC card) — loyalty savings printed as separate
  lines under the item.
- **All four** — produce by weight (`2.31 lb @ 0.59 /lb`), multi-buys (`2 @ 3.99`), tax-flag letters
  after prices, and non-item lines: subtotal, tax, deposits, bag fees, payment, change.

Three of the four print discounts as their own lines, so attaching a discount to the item it belongs
to — and marking that entry `onSale` — is core, not polish.

## OCR engine candidates

From each engine's upstream project: [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)
(PP-OCRv6), [Indra](https://github.com/datalab-to/indra), [OXR](https://github.com/SoMarkAI/OXR)
and [Unlimited-OCR](https://github.com/baidu/Unlimited-OCR). Slice 0 picks one.

| Engine | Runs on | Why it is a candidate | Watch for |
|---|---|---|---|
| **PP-OCRv6** (medium / small) | CPU | Apache-2.0; detection + recognition with line boxes; ONNX / OpenVINO runtimes | Emits text boxes, not rows — rebuilding rows is ours. Medium needs x86_64 and ~6 GB free while reading a 12 MP photo (slice 1) |
| **Indra OCR** | CPU | ~1M params, very fast; lines with boxes **and reading order**; Markdown / JSON output | Small model, "moderate accuracy"; weights are OpenRAIL-M |
| **OXR-1.0** | GPU | 1.3B document-parsing VLM; Markdown / JSON with coordinates; strong benchmark claims | Documented for Transformers / vLLM, so on an AMD GPU ROCm is untested. Only if both CPU engines fall short |

Not candidates: **Unlimited-OCR** (NVIDIA-only, which rules it out for an AMD- or CPU-only
deployment) and **Tesseract** (far behind both CPU candidates on the same benchmark).

Host: the OCR stack runs as its own container on a host with the CPU and memory to spare — a
12 MP photo peaks at ~6 GB (slice 1), more than a small shared Docker VM has. Where it is
deployed is tracked outside this repo; MealDeal only needs `OCR_BASE_URL`.

## Data model

| Table | Key columns | Notes |
|---|---|---|
| `receipts` | id, merchant_id (FK, nullable), purchased_at, status, failed_stage, error, ocr_text, ocr_engine, subtotal, tax, total, image_hash, created_at | `status`: UPLOADED → OCR_DONE → PARSED → READY → CONFIRMED, or FAILED with `failed_stage`. `image_hash` (unique; slice 4) refuses the same photos uploaded twice. Slice 4 adds `flags`, a JSON list of `ReceiptFlag`: the item-count check compares against a count the receipt prints and no column stores, so the receipt-level flags cannot be re-derived at read time. |
| `receipt_images` | id, receipt_id (FK, cascade), position, path, content_type, bytes | A long receipt is several photos, in order — unique on (receipt_id, position). Files under `RECEIPTS_DIR`; `path` is relative to it. |
| `receipt_lines` | id, receipt_id (FK, cascade), position, item_number (nullable), printed_text, description, quantity, unit_price, weight, weight_unit, line_total, discount, savings, tax_flag, flags, pantry_item_id (FK, set null, nullable), size_amount, size_unit, match_source, decision, price_entry_id (FK, set null, nullable) | Unique on (receipt_id, position). `match_source`: ALIAS / SUGGESTED / MANUAL. `decision`: PENDING / INCLUDE / EXCLUDE / IGNORE_ALWAYS. `flags`: a JSON list of `ReceiptLineFlag`. `savings` (nullable, from slice 0's second pass): a "You saved" amount printed under a price that is already what was paid, as Food Lion prints it — informational, already in `line_total`, so no check subtracts it; slice 6 marks the entry `onSale` from it as from `discount`. `price_entry_id` is what makes confirm idempotent. Both links set null: a deleted item or entry un-matches the line rather than erasing what the receipt printed. |
| `receipt_aliases` | id, merchant_id (FK), match_key, printed_text, pantry_item_id (FK, cascade, nullable), size_amount, size_unit, ignored, created_at, updated_at | Unique on (merchant_id, match_key) — `item:<number>` when printed, else `text:<folded text>` (decision 5; case, whitespace and the 0/O, 1/l/I look-alikes folded — `receiptAliasMatchKey`). `printed_text` is kept for display. Null item + `ignored` = always ignore at this store. |
| `price_entries` | + receipt_id (FK, nullable, ON DELETE set null) | Deleting a receipt keeps the prices it produced: the history is the precious part, the same reasoning as `archived`. |

New enums (TS `enum`, SCREAMING_SNAKE key and value): `ReceiptStatus`, `ReceiptStage` (OCR /
PARSE / MATCH — confirm is a request that answers its caller, not a background stage),
`ReceiptLineDecision`, `ReceiptMatchSource`, `ReceiptLineFlag` and `ReceiptFlag` (slice 2's
line- and receipt-level checks, plus slice 4's `POSSIBLE_DUPLICATE`), and
`PriceSource.RECEIPT` (whose arrival means `MANUAL`'s doc comment stops saying "off a receipt").

Config additions (`common/settings.ts`, the only reader of `process.env`):

- `OCR_BASE_URL` — optional. Unset means receipt import is off, and `Query.appConfig` says so — the
  same honest-state pattern as the ingestion pause.
- `OCR_TIMEOUT_SECONDS` — default 300, per photo. A setting rather than a constant because OCR time
  is the OCR host's CPU: 14 s to a minute for one 12 MP photo across the machines measured so far.
- `RECEIPTS_DIR` — default `./data/receipts`; `/data/receipts` in Docker, on the same volume as the
  database (the deploy compose's "the ONLY precious state" comment changes with it).
- The parser reuses `OPENAI_*`. A separate receipt-model setting only if slice 0 shows another model
  parses better.

## Ordered slices

Each slice is one reviewable PR. `pnpm check` green + the required test tiers before it lands.

0. **Spike: pick the OCR engine.** Not app code — a throwaway script outside the repo. Photograph
   2–3 receipts per store, including a long Costco receipt, one with produce by weight and one with
   card savings. Run each through PP-OCRv6 and Indra (OXR-1.0, on a GPU, only if both struggle),
   rebuild the rows, send the text to Qwen with a draft parse prompt, and score: lines found,
   prices right, discounts attached, store and date right. Outputs: the engine and what its host
   needs, the photo resolution it needs, and per receipt the **redacted** OCR text plus the
   expected parse — committed as the fixtures slices 1–2 test against.
   Deps: [].

1. **OCR service and adapter.** The chosen engine runs as its own container on the LAN — its native
   server if it has one, otherwise a minimal HTTP wrapper — deployed as its own stack, not shipped
   in the MealDeal image. In MealDeal: a `ReceiptTextReader` port declared in
   `features/receiptImport/types.ts`; `third-party/<engine>/adapter.ts` owns transport (timeout,
   response-size cap); `service.ts` is the anti-corruption layer that rebuilds printed lines from
   boxes — drop boxes below a confidence cutoff, fit the page tilt from the boxes, group by
   vertical overlap, order left to right. Add
   `OCR_BASE_URL` to settings, `.env.example`, the README and the deploy compose; expose
   `receiptImportEnabled` on `Query.appConfig`; list any provider package in `eslint.config.js`.
   Tests: unit — two columns rejoined into rows, a tilted photo, an item name wrapping onto a second
   line, a low-confidence stray box beside a row, an empty result, timeout, oversize response;
   `settings.spec.ts`; `appConfig` integration.
   No live OCR in CI.
   As built: PP-OCRv6 medium in `deploy/ocr/` behind a small standard-library HTTP wrapper
   (PaddleX's own serving wants base64 JSON and adds a serving stack); the port reads photos into
   `ReceiptOcrInput`, so slice 4 hands its result straight to `updateReceiptOcrText`. Slice 0's
   redacted boxes are a fixture whose rebuilt rows must equal slice 2's text fixture. Two findings
   for the host: PaddlePaddle 3.3.x fails every inference on x86 with oneDNN (pinned to 3.2.2,
   which reads slice 0's receipt box for box as the spike did), and one 12 MP photo peaks at
   ~6 GB of memory, so the stack needs a host with that much to spare while it reads.
   Deps: [0].

2. **Receipt parser — `features/receiptParser/`.** OCR text in, structured receipt out, through the
   existing `JsonChatCompletion` port and the same pattern as `ingest/extractor.ts`: prompt + Zod
   schema, finish reason checked first, the model's shape never trusted. Needs the `<think>` fix
   from slice 0's findings first. Output: the store — picked from the known stores the caller
   passes in, so "COSTCO WHOLESALE #347" and "Costco" stay one store; a store it does not know
   comes back by name, for slice 4 to create — the purchase date, the lines (item number, printed
   text, best-guess description, quantity, unit price, weight + unit, line total, discount, tax
   letter), subtotal, tax and total: what `updateReceiptParse` takes. Discount lines fold into the
   item they apply to; non-item lines are dropped, and so is a line whose total cannot be read (the
   subtotal check reports the gap). Checks computed in code rather than by the model, as flags.
   Per line: quantity × unit price, or weight × unit price, ≠ line total — within one cent, since
   the register rounded the product and a 3-for-$10 price prints as 3.33. Per receipt: lines −
   discounts ≠ subtotal and subtotal + tax ≠ total — to the cent, since sums of printed amounts
   hold no rounding and a one-cent slack would pass a lone misread last digit — and a printed item
   count that matches neither the lines nor their quantities. Any of them usually means a misread
   or a missed line.
   Tests: unit on every slice-0 fixture with recorded model responses; every check at and just past
   its boundary; a malformed response rejected; truncation.
   Revised by slice 0's second pass: weight, multi-buy, discount and savings rows the model returns
   as entries of their own are folded into their item in code; a printed item count is kept only
   when its digits stand beside ITEMS in the OCR text; and a "You saved" note under a price that is
   already net goes to `savings`, not `discount`.
   Deps: [0].

3. **DB + entities: `receipt`, `receiptAlias`.** The tables above, `price_entries.receipt_id` and
   `PriceSource.RECEIPT`; migration generated, never hand-written. Both entities copy the `deal`
   slice. Photos sit behind a small storage port with a filesystem implementation rooted at
   `RECEIPTS_DIR`.
   Tests: integration — lines and images cascade with their receipt; deleting a receipt leaves its
   price entries with `receipt_id` null; one learned name per (store, match key); a learned name
   goes with its deleted item. Unit for both services.
   Deps: [].

4. **Upload + pipeline — `features/receiptImport/`.** `Mutation.uploadReceipt(images)` through
   Yoga's multipart upload: one or more photos, image types only, a per-photo size cap. It stores the
   photos, creates the receipt as UPLOADED and answers immediately; processing runs in the
   background, one receipt at a time — OCR, then parse (and match, once slice 5 lands; until then
   PARSED is the last stage). The parse stage hands the parser the known stores (which needs a
   merchant list method), creates the store it names when it is not one of them, and stores the
   receipt-level flags in `receipts.flags`. A failure records its stage and error,
   `retryReceipt(id)` restarts there, and startup resumes unfinished receipts. Duplicates: an
   identical photo is refused at
   upload; the same store + date + total after parsing is flagged, not blocked. Queries
   `receipts(statuses)` and `receipt(id)`, and `deleteReceipt(id)`. Web: a Receipts view under
   Pantry — upload (`accept="image/*"` with `capture`, so a phone opens its camera), a list with
   each receipt's status, polling while any is processing.
   Tests: unit — each stage's failure and retry from that stage, one-at-a-time processing, resume on
   startup, both duplicate guards; integration — upload and the receipt queries; web specs,
   `jsx-a11y` clean.
   As built: `uploadReceipt(images: [File!]!)` takes 1–10 images of at most 25 MB each (what the
   OCR service accepts), checked with Zod at the argument and again by the web before sending, and
   answers `ReceiptImportDisabledError` while `OCR_BASE_URL` is unset — as does `retryReceipt`. The
   queue lives in the `receiptImport` service, one per service graph: receipts run in the order
   queued, and each stage runs only from the status before it, so a retried parse never re-reads
   the photos. A failure records its stage and the error's own message; a retry puts back the
   status that stage starts from (OCR → UPLOADED, PARSE → OCR_DONE). Startup queues UPLOADED and
   OCR_DONE receipts, oldest first, before the server listens. OCR that reads no text at all fails
   the OCR stage rather than saving an empty OCR_DONE: the parser can do nothing with it, and a
   retry reads the same photo the same way, so the message says to retake the photo. The photo
   check is in `addReceipt` (a `ConflictError`) and a unique index on `image_hash` backs it, so two
   uploads racing past the check cannot both land. The purchase check compares the store, the
   purchase day in the server's zone (the zone the parser reads the printed time in) and the total
   to the cent with every other receipt, and adds `POSSIBLE_DUPLICATE` to the new one only.
   `deleteReceipt(id)` moved here from slice 6: a receipt that failed for good needs a way out,
   and the photo check would otherwise refuse uploading that photo again. `Receipt.lines` is
   exposed read-only, for slice 6 to build on. Yoga buffers a multipart body before the argument
   check runs; capping the parser itself (Yoga's `formDataLimits`) belongs with F11, when the
   endpoint leaves the LAN.
   Deps: [1, 2, 3].

5. **Matching.** The last pipeline stage, PARSED → READY. A learned name for (store, match key)
   gives the item and pack size, or ignore. Otherwise one text-only LLM call with the unmatched lines
   and the pantry catalog (name, brand, usual size) suggests an item or none; an id not in the
   catalog is dropped. Pack size: the learned name's, then the item's usual size, then left for you.
   A line sold by weight takes its weight as the size. When a line's item number has no learned
   name, fall back to its printed text, compared folded against the `printed_text` of the names
   learned at that store: a faded number misreads (`901863` for 1901863 on slice 0's second pass),
   and would otherwise miss the name learned under the right one.
   Tests: unit — learned-name hit, learned ignore, a name learned at another store not applied, an
   invented id dropped, the size order, a weighted line; integration.
   Deps: [3, 4].

6. **Review + confirm.** The receipt photo beside its lines, and every field free text you can
   correct: item (autocomplete over the pantry; a name not in it becomes a new item, with brand and
   size), size + unit, quantity, price. A line with neither a learned name nor a suggestion opens
   with the item blank — type it in, or leave it blank and it is not saved. Per line: **Exclude**
   (this receipt only) and **Always ignore at this store** (a learned ignore). Slice 2's flags show
   on the lines and receipt they concern. Repeated rows of one item at one price confirm as a
   single entry with that quantity. `Mutation.confirmReceipt(id, lines)` creates any new
   items, adds price entries (source RECEIPT, the receipt's store, `observedAt` = purchase date,
   `onSale` when the line has a `discount` or `savings`), learns names (item + pack size, or
   ignore) and marks the receipt CONFIRMED — idempotent per line. (`deleteReceipt(id)` landed with
   slice 4.) An undated receipt — Food Lion's prints no date — never gets slice 4's
   possible-duplicate check (`hasPurchaseTwin` in `features/receiptImport/service.ts` returns early
   without a purchase date), so once review supplies the date, confirm should run that check.
   Tests: unit — new item, name learned with its size, Exclude vs Always ignore, a blank line
   skipped, a re-run after a partial failure creates no duplicates, confirming a confirmed receipt
   refused; integration — confirm end to end, the entries visible through `PantryItem.priceEntries`
   and the insight; web specs, `jsx-a11y` clean.
   Deps: [3, 5].

## Slice 0 — first pass (2026-11-05, one Aldi receipt)

Preliminary: one receipt from one store, to be redone with 2–3 per store. A phone photo, 12 MP,
crumpled, slightly tilted, with fading digits in the price column and the header cut off.

| Stage | Result |
|---|---|
| PP-OCRv6 **medium** | 31 of 31 items, every price right — they sum to the printed subtotal, $78.72. 45 s on an M3 Max CPU (Paddle backend; OpenVINO / ONNX not tried). |
| PP-OCRv6 **small** | Three prices misread (1.85 → 1.35, 0.89 → 0.39, 0.96 → 0.95), none of them low-confidence. 13 s. |
| Row rebuild | Every name paired with its price; fitting the tilt from the boxes was enough. One stray box (`2`, confidence 0.32) on the background beside a row; every real box scored ≥ 0.84. |
| Qwen3.6-35B-A3B parse | 31 lines with item numbers, weighed produce attached to its item, store (from the help URL), date, subtotal, tax and total all right. 111 s for 3.4k output tokens. |
| Checks | Lines-vs-subtotal caught both failures: small's misread digits, and the LLM reading the stray `2` as quantity 2. With a 0.5 confidence cutoff, the run is clean. |
| Indra OCR | Not run yet. |

What it changed: the learned-name key is the item number when one is printed (decision 5); the
row rebuild drops low-confidence boxes (slice 1); medium over small, since in a background job
accuracy is worth more than 30 seconds, and the arithmetic checks are the only thing that catches
a confidently misread digit. At ~2.5 minutes a receipt, background processing is a requirement.

One existing defect it surfaced: this llama-server returns an empty `<think></think>` block before
the JSON, even in `json_object` mode. `ingest/extractor.ts` and the URL importer's LLM fallback
(`third-party/productPage/service.ts`) both `JSON.parse` the raw content, so against this server
they fail with "LLM returned non-JSON output". The fix belongs in the openai adapter — the provider
boundary — and is a prerequisite for slice 2.

Still to do: 2–3 receipts each from Costco, Food Lion and Harris Teeter (and more from Aldi);
Indra OCR; timing and memory on the deployment host (slice 1 measured x86 with oneDNN only under
Rosetta on an M3 Max: 14 s at 10 threads, 29 s at 4, ~6 GB peak), with OpenVINO or ONNX as the
alternatives if that is too slow or too large; and a check that the photo includes the receipt's
header.

## Slice 0 — second pass (2026-12-03, six receipts)

The first pass's Aldi receipt as the control, two more from Aldi, and one each from Costco, Food
Lion and Walmart, through the code as built: PP-OCRv6 medium natively on the M3 Max (the OCR
image's pins: paddleocr 3.7.0, paddlepaddle 3.2.2), `rebuildPrintedRows`, and the receipt parser
against Qwen3.6-35B-A3B on llama-server, with Aldi, Costco, Food Lion and Harris Teeter as the
known stores. Every parsed line was checked against the photo.

| Stage | Result |
|---|---|
| PP-OCRv6 **medium** | Every item price and discount on all six right (121 amounts), including a faded 2.85 that reads as 2.35 by eye. 41–48 s a photo, 46–103 boxes, ~14 GB peak memory. Misses: two faded Costco item numbers (`901863` for 1901863, and one cut to five digits), an item count whose first digit is lost in a fold, and Costco's white-on-black date (its footer repeats it). The control read box for box as in the first pass. |
| Row rebuild | Every item paired with its price on all six. One totals block (Aldi, paper curled the other way from the page's tilt) paired each amount with the label below it; the model still read the subtotal, tax and total right. Nine boxes were specks on the table beside the receipt: the 0.5 cutoff dropped seven and nothing real, and the two it kept (0.70, 0.72) did no harm. |
| Qwen3.6-35B-A3B parse | Store right on all six: Costco from "Costco Visa" with its logo cut off, Walmart (not a known store) by name. Every date right, and Food Lion's (none printed) left null. The control was unchanged: 31 lines, no flags. Elsewhere, rows that continue the item above came back as lines of their own: Aldi's `2 @ 0.89` multi-buy rows, a `(N)` weight row (even though the prompt covers it, and the control's parsed right), and Costco's two instant savings, which the parser then dropped for having no total. Food Lion's "You saved" rows, informational because its prices are already net, were subtracted as discounts, two of them from the wrong item. Two values that are not printed were made up: an item count whose digits were cut off, and Food Lion's subtotal. 0.75–3.8k output tokens: 61 s for the control at 58 tok/s, and 2–4 min each for the rest while the machine was short of memory. |
| Checks | Every receipt that parsed wrong was flagged, each time by the subtotal check, and the two that parsed right raised nothing. One flag had a bad basis: an item-count mismatch against the made-up count, which a correct parse would raise too. One check passed by chance: 35 lines parsed where 33 rows and 35 items were printed. |
| Indra OCR | Not run (install blocked). |

What it changed: receipts do not break at OCR or the row rebuild. They break at the parse, and
always at a row that continues the item above it. Those rows come in three known shapes: a weight
row, a multi-buy row, and a discount row that names its item (`0000399032 /1901863 20.00-A`). So
the parser now folds them into their item in code rather than trusting the prompt. A weight or
multi-buy row with no item number, whose total is the item's own or none, becomes that item's
weight, quantity and unit price, looking past the amount-less gross and tare rows. An entry that
holds only a discount (or a saving) goes to the item whose number it prints, matched on the end of
the number since OCR drops a faded leading digit, and otherwise to the item above; it is no longer
dropped. A printed item count is kept only when its digits stand beside ITEMS in the OCR text. With
those, this pass's recorded replies for all three Aldi receipts, Costco and Walmart parse with
every line right and no flags; the five are now parser fixtures, redacted. Food Lion's "You saved"
notes have a place of their own, a nullable `savings` on the line that no check subtracts, and
they are the on-sale signal slice 6 wants. The prompt now asks for `savings`, for a multi-buy row
to join its item, for a discount to go to the item it numbers, and for the item count and subtotal
only when printed. Food Lion's recorded reply still subtracts its notes as discounts, which code
cannot tell from real ones, so it stays flagged. The exact subtotal check caught every error here,
so it stays exact.

Still to do: run the revised prompt against the model on all six — **not verified**: this pass's
model server was stopped for memory before the prompt changes could be tried, and was still down
when they landed; if the model still invents a subtotal, check it in code the way the item count
is. Harris Teeter (none yet) and a second receipt each from Costco, Food Lion and Walmart; Indra
OCR; timing and memory on the deployment host.

## Follow-ups (deliberately deferred)

- **F1 — Scheduled price refresh.** Re-fetch each tracked item's URL on the idle ingest cron and
  append a `PriceEntry` with `source = IMPORT`. Deferred: it bets reliability on scraping surviving
  bot detection. Deps: [v2 10].
- **F2 — Coupon ↔ pantry matching.** Once ingestion is re-enabled, surface "there's an active coupon
  for an item you track" via the shared taxonomy + item name. Deps: [ingestion re-enabled].
- **F3 — Receipt import.** Promoted to this plan.
- **F4 — Price-drop notifications.** When a new entry crosses `targetPrice` or lands `GREAT`.
  Deps: [v2 7].
- **F5 — Rename `CouponType` → `Category`.** Optional debt from decision 1; needs a `Deal.category`
  disambiguation first. Deps: [].
- **F6 — CSV export/import** of pantry items + price history. Self-hosted data should be portable.
- **F7 — Playwright e2e**, once that infra lands (still owed from v1's Definition of Done).
- **F8 — Shelf check.** Comparison groups across brands ("Laundry detergent": Tide, Gain, Kirkland,
  locked to one unit dimension) and checking a price without saving it, judged against your usual
  price for the group. Needs `buildPriceInsight` to judge any candidate unit price, not only the
  latest entry. Open question then: groups (recommended) vs. brandless items with the brand on each
  price entry. Deps: [v2 7].
- **F9 — Shelf-tag or flyer photo → shelf check**, reusing slices 1–2. Deps: [F8, 2].
- **F10 — Emailed receipts** through the paused IMAP pipeline, entering at the parse stage — they
  are already text, so no OCR. Deps: [4].
- **F11 — Access from outside the LAN, with authentication.** `/graphql` has none, which is fine on
  the LAN and is not once it is reachable from the internet and accepts uploads — which is also
  when the multipart parser wants a hard size cap of its own (Yoga's `formDataLimits`, through
  `@whatwg-node/fetch`), not only slice 4's check on the parsed arguments. Deps: [].
- **F12 — Re-read stored receipts** with a newer OCR engine or prompt. Deps: [4].

## Definition of Done (per slice — from AGENTS.md)

`pnpm check` green · a **unit** test for every new service and an **integration** test for every new
resolver · all inputs Zod-validated at the boundary · `packages/contract/schema.graphql` and
`packages/web/src/graphql-env.d.ts` regenerated **and committed** · migrations generated, never
hand-written · no `process.env` outside `common/settings.ts` · no `console.*` · no layer crossings ·
web changes `jsx-a11y` clean · README and `.env.example` updated wherever config or behaviour moved ·
no receipt photo, membership number or card digits in a committed fixture.
