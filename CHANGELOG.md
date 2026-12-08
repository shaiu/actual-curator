# Changelog

## 0.8.5 — summary and history default to the current month

- `GET /v1/budget/summary` and `GET /v1/budget/history` take the current month when `month` is left out, as the other
  budget routes do. Before, they answered 400.
- A malformed query parameter is named in the 400 (`month: …`, `period: …`, `since: …`). Before, the message said
  `body: …`, though no body was sent.

## 0.8.4 — the summary says where the month's budget came from; each runway estimate carries its notes

- `GET /v1/budget/summary` returns `funding`: signed steps (carried in from the month before, income this month, the
  month before's overspending, money outside the plan's lines, the plan's lines) that add up to `leftOver`
  (= `carryOverOut`), and `linesAboveIncome` (budgeted to the lines minus income; negative when income is more).
- `GET /v1/budget/runway` returns `atPlan.notes`: the plan-amount estimate's own complete list of notes. The top-level
  `notes` are unchanged and belong to the recent-income estimate.

## 0.8.3 — the pace line names its basis; the advisor reads the same figures

- 0.8.2's version bump reached `main` without a tag, so no 0.8.2 image was built. 0.8.3 is the first published
  release with 0.8.2's changes (below).
- `GET /v1/budget/status` returns `daily`: the day-to-day hero, computed once for the page and the advisor. `held` and
  `left` include balances carried from earlier months; the pace is this month's budget alone (`paceBasis:
  this_month_budget`), as each line's mark already was. `pace` is `faster`, `slower`, `on` or null, and
  `carryCoversGap` says the carried balances still cover a faster pace.
- The page splits the held total into this month's budget and carried balances, and under the pace line says what was
  spent, what was expected and that carried balances are not counted. A faster pace the carried balances still cover
  is grey, not amber (the per-line rule already nets them out).
- `GET /v1/budget/propose` returns `availableFrom`: this month's own To budget and the later month, if any, whose
  lower To budget set `available`.

## 0.8.2 — the pace line says which way, and a negative free amount says what to do

- The budget page's pace line says "Spent ₪X more than expected by today" (or less) instead of "₪X ahead of today's
  pace", which read as good news when it meant spending faster than expected. The legend uses the same words, and so
  does the Hebrew.
- When the money without a job is negative, its hint says the lines were given more than came in, and to take that
  back from a line or it comes out of next month's money. Before, it called a shortfall a cushion for next month.

## 0.8.1 — the not-in-the-plan hint follows the numbers

- The budget page's "Not in the plan" hint shows only while one of those categories is still overspent. Before, it
  kept saying "until it is covered" after a cover had brought every balance to zero. For a past month it now asks the
  advisor to cover that month's overspending, which 0.8.0 made possible, instead of adding the categories to the plan.

## 0.8.0 — cover a past month's overspending

- A past month can now be covered. `GET /v1/budget/propose?month=<past>` answers with `mode: "cover"`: one line per
  overspent category (largest first), each up to its overspend, out of that month's own To budget. `POST
  /v1/budget/apply` for a past month accepts only such a cover (`400 bad_category` for any other category, `400
  over_cover` above a category's overspend) and journals it as `op: "cover"`. A cover costs no later month anything:
  the next month already lost that overspending, and gets the same amount back as last month's leftover. Rollover and
  excluded categories are never covered. `move` still refuses a past month. Every proposal now carries `mode`
  (`fund` for this month and later).
- The budget page shows a past month's cover proposal when there is something to cover.

## 0.7.0 — plan by month, forecast, year view, afford and earmarks

- Plan version 2. A fixed or variable line can carry `byMonth` (shekels in one calendar month), `from` and `until`; an
  income source can carry `from`, `until` and `months`; the plan can carry a `floor`. A version 1 plan loads as version 2
  with every line and source unchanged, and `propose`, `status`, `pace` and `runway` give the same numbers for it.
  `PUT /v1/budget/plan` now refuses a key it does not know (for example `bymonth`) instead of dropping it.
- `GET /v1/budget/forecast`: the plan month by month for this month and 12 more, at expected income and at the lower
  three-month average, with the lowest month and the first short month.
- `GET /v1/budget/year`: for each line what the year plans, what was budgeted and spent to date and what is left, with
  income planned against landed. Everything outside the plan's lines is one combined figure; excluded categories are not named.
- `GET /v1/budget/afford`: one verdict from a ladder: the line's envelope, then other lines' slack as moves, then the
  year against the floor (`unknown` / `no_floor` without one). `line.leftAfter` is the line's final state and is null on
  the year rung. A `categoryId` that is not a line is `400 bad_category`, the same text for every case.
- `POST /v1/budget/earmarks` and `POST /v1/budget/earmarks/:id/close`: set money aside for a yes, checked again under
  the write lock (`409 no_longer_fits` when the budget changed), and free it. Accepted moves are written in one call and
  show in `/history`. New errors: `bad_year`, `bad_month`, `bad_category`, `no_longer_fits`, `no_earmark`,
  `already_closed`.
- `GET /v1/budget/runway`: the always-note now says that each line counts at this month's amount and each source at its
  expected amount every month; `budget_forecast` follows the plan month by month.
- Contract fixtures for the new routes in `contract/budget/`.
- `POST /v1/budget/move` refuses money an open line earmark holds: `409 earmarked`, with the earmarks and the most that can
  move in the message. `GET /v1/budget/status` never suggests a move of earmarked money; its pace lines are unchanged.
  With no open earmark every response is the same as before.
- `GET /v1/budget/forecast` and `/afford`: in the low run a source limited to some months, or one that was not active in all
  three averaged months, keeps its expected amount instead of being cut to its three-month average.
- `POST /v1/budget/earmarks/:id/close` no longer fails after the close is saved when the month snapshot cannot be read; the
  line is then null.

||||||| f3f6932

## 0.6.3 — three gaps in the runway and history answers

- `GET /v1/budget/runway`: the "money already in category balances" note now looks at every spending category, not only
  the plan's lines.
- `GET /v1/budget/runway`: `incomeMonths[].other` leaves out excluded categories, so a single deposit there cannot show
  that category's amount. Neither estimate uses `other`.
- `GET /v1/budget/history`: an apply that also budgeted categories outside the plan's lines now says so in
  `counterpart`, instead of reusing the wording for a move's other side.

## 0.6.2 — the runway also estimates at the plan's expected income

- `GET /v1/budget/runway`: new `atPlan` field, a second estimate with the same available money and monthly plan against
  the counted income sources' expected amounts. It carries the income, the sources, the gap and how long the money
  lasts. The top-level fields are unchanged: they remain the estimate at the last three months' income.

## 0.6.1 — the runway compares each income source with the plan

- `GET /v1/budget/runway`: when a counted source's three-month average is more than 10% from its expected amount, a note
  gives both figures and the deposit count. Above the plan reads "less", below it "longer". It replaces the note that
  took its direction from the deposit count, which could point the wrong way for an irregular source. No figure changes.

## 0.6.0 — month summary, history, accounts and runway routes

- Four read-only routes: `GET /v1/budget/summary`, `GET /v1/budget/history`, `GET /v1/accounts` (balances and recent
  transfers) and `GET /v1/budget/runway` (how long the saved plan lasts against its regular income, with notes on what
  the estimate leaves out). Every figure is computed by the curator.
- Excluded categories are not listed by name, id or rows in these routes; their money is only part of the combined
  figure for everything outside the plan's lines.
- `stale_plan` no longer names an excluded category that is missing or hidden in Actual; it only counts it.

## 0.5.0 — always-review payees

- API-managed always-review list on top of the config `reviewPayees`: `GET/POST/DELETE /v1/review-payees`,
  persisted in `<dataDir>/review-payees.json`. Adding a payee deletes its single-condition rules, both
  `imported_payee is` and Actual `payee is <id>` (`deletedRules[].kind`); multi-condition rules that mention it come
  back as `otherRules`. A payee no transaction in the last 365 days was imported under is refused (404 `unknown_payee`);
  a config-only payee cannot be removed (409 `config_payee`); a failed delete midway is 502 `partial_delete`.
- An always-review row that a rule already categorized is tagged `#review` with its category kept, and stays in review
  until answered (even after the payee leaves the list).
- Answering an always-review row creates no plain rule (`ruleSkipped: 'review_payee'`); `POST /v1/rules` without
  `notesContains` for one is 409 `review_payee`; promotion skips them.
- Payee names are compared trimmed, lower-cased and with whitespace runs collapsed, everywhere.
- `GET /v1/rules` adds `payeeName` for rules keyed on an Actual payee id.

## 0.4.1 — fewer false alarms

- `pace()`: a variable line spent exactly to its budget (balance 0, spent > 0) is `watch` ("used up"), never `off`;
  fixed and set-aside lines keep their own rules. A negative balance is still `off`; a line ahead of pace with money left is unchanged.
- A pace event for an overspent line (negative balance) has its own id, `pace:<month>:<categoryId>:over`, so acking
  an ahead-of-pace `off` no longer hides a later real overspend. The `/budget` legend now reads: red = over budget,
  amber = spending faster than the month or used up.
- New status event kind `unplanned` (`unplanned:<month>:<categoryId>`, with `balance` as Money): a category
  the plan does not track that is overspent is announced. Excluded categories never produce it; it can be acked.

## 0.4.0 — what went out of each line

- New page `GET /budget/category?month=YYYY-MM&id=<category id>`, behind the same Cloudflare Access
  check as `/budget`: one category's transactions for the month, newest first (date, payee, account,
  memo; refunds as a green "+"), its spent / budgeted / left from `/v1/budget/status`, a summary
  (count and largest), and month arrows. Every line on `/budget` links to it.
- An unknown id or a malformed month is a 404; a failed read is a 502 error page, never an empty list.
  When the rows do not add up to the budget's spent figure, the page says so.
- `/budget/*` is routed to the page app (it was an exact match on `/budget`).

## 0.3.4 — clearer wording

- The unplanned hint named "next month", which read as if November's payments were charged to
  December (Shai, 2026-11-22). It now names the viewed month and says its free money is overstated
  until the overspend is covered.

## 0.3.3 — what the plan does not track

- `GET /v1/budget/status` adds `unplanned` and `excluded`: visible expense categories with spending or a
  negative balance this month that are not in the plan, and the plan's `excluded` ones with activity
  (`offPlan()` in `src/budget/pace.ts`), largest spend first. Measured 2026-11-21: seven categories held
  -22,960.83 with no line in `/status`, on the page or in the advisor's messages.
- `/budget` renders them; `excluded` is collapsed and labelled as a decision.

## 0.3.2 — free money before moves

- `propose`: `need = max(0, planned - budgeted, -balance)`. Measured 2026-11-21: Kvish6 planned 55,
  spent 127, so `need` was 0 and its ₪72 overspend was left for December while ₪16,864 sat unassigned.
- `suggestMoves(plan, lines, today, free)`: each off line's shortfall is taken from `free` (the
  proposal's `available`) first; only the remainder becomes a move. `/status` passes it. The status
  contract fixture now has `toBudget: 0`, so it still shows a move.
- `/budget`: hint lines under "left" and "money without a job", and the colour legend.

## 0.3.1 — /budget reads carry-over

- A line's bar and "spent X of Y" use `balance + spent` (what the envelope held this month), and the
  hero's "left" is the sum of the lines' balances. Measured 2026-11-21: Entertainment read "₪941 of ₪0"
  with ₪133 left, because ₪1,074 had carried in.
- Lines with nothing held and nothing spent are hidden; names are wrapped in `<bdi>`; `moves` render as
  `from ← to amount` and only while the proposal gives nothing.

## 0.3.0 — a budget page

- `GET /budget` (`src/http/budget-page.ts`): a read-only page over `GET /v1/budget/status` and
  `GET /v1/budget/propose`, called in-process through the API app with its own bearer token, so it
  shows exactly the JSON the advisor reads and holds no budget math of its own. Same Access check,
  headers (no-store, `default-src 'none'`) and language cookie pattern as `/money`. A past month shows
  status only; a month with no plan says so.
- Layout from reference apps: one "left for day-to-day" number with a pace line (Monarch flex,
  PocketGuard leftover), a bar per variable line with today's expected mark (Copilot), and
  over/left per line coloured by `status` (YNAB).

## 0.2.1 — plan accounts are checked; overspending cover is not double-counted

- `PUT /v1/budget/plan` and every route that loads the plan answer 409 `stale_plan` when an income
  source's `account` is not an open on-budget account id. The message lists `name=id` for each valid
  account. Measured 2026-11-21: a plan saved with `account: "Hapoalim"` matched no deposit and
  `landed` stayed `[]` with no error.
- `propose` and `apply` keep two budgets. Every shekel comes out of this month's To budget. Only the
  part that does not cover this month's overspending comes out of `min(later To budget)`, because a
  later month already lost that overspending. New fields: `proposal.coversOverspend` and
  `lines[].covers`; `proposed - coversOverspend <= available`. A carryover category is not covered
  this way: its overspend never left next month's To budget. Measured 2026-11-21: a 29,275.30
  proposal left 20,865.22 free after apply, because about 20,865 of it covered spent lines.
- `CategoryMonth.carryover` and `accounts()[].closed` are read from Actual.

## 0.2.0 — a monthly envelope budget

- Seven routes under `/v1/budget` run the monthly envelope budget: `GET`/`PUT /plan`, `GET /propose`,
  `POST /apply`, `POST /move`, `GET /status` and `POST /status/ack`. Every number is computed in
  code (what to fund, what is on pace, what to move); an assistant only quotes and applies them.
- Requests take shekels (at most 2 decimals). Responses give `{amount, formatted}`, with `amount`
  in agorot. The plan itself is kept in shekels.
- The plan lives in `$DATA_DIR/budget/` (`plan.json`, `plan-history.jsonl`, `writes.jsonl`,
  `state.json`, each written atomically). It is not seeded: with no plan saved, propose and status
  answer 409 `no_plan`. A plan category that is missing or hidden in Actual is 409 `stale_plan`.
- Past months are read-only (400 `past_month`). Excluded categories never appear in a proposal, in
  status or in suggested moves. A protected category is never a move source, and neither is a
  category that is not in the plan.
- A proposal never funds more than the lowest To budget of that month and every later month Actual
  has data for, because Actual carries a month's leftover into the next. Apply checks the same
  limit, and a change in any of those months makes the proposal stale (409 `stale_proposal`).
- Status gives pace per category, suggested moves and events: income landed (on-budget accounts,
  and the source's account if the plan names one), a fixed transfer that did not arrive, a
  category on `watch` or `off`, and rows waiting for review. Events repeat until acked with
  `POST /status/ack`. Carried-over balance is not counted as overspending.
- Propose, apply and move sync with the Actual server first; if that fails they answer 503
  `sync_failed` and write nothing. A write Actual could not confirm is journaled as `unconfirmed`.

## 0.1.6 — a readable money page

- `GET /money`: one phone-sized page, Hebrew (right to left, the default) or English, that says what
  was spent and what came in this month, how that compares with last month at the same day, where
  the money went (categories biggest first, as bars), and the watched categories this month against
  last month. Earlier months are one tap away. Numbers are the reports' numbers: report exclusions
  apply and refunds reduce a category.
- The page is served only behind Cloudflare Access. Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`; the
  app verifies the signed-in person's Access token itself (signature, audience, issuer, expiry), so
  the LAN port does not open it and service tokens do not count as a person. Without both settings
  the page does not exist.
- `MONEY_WATCH_CATEGORIES`: category labels or ids for the watched list.

## 0.1.5 — nothing is filed into a hidden category

- A row that lands in a hidden category goes to review, uncategorized, instead of being accepted as a
  rule hit. This covers a row Actual filed at import and a row a curator-readable rule would file.
  The classifier is offered the visible categories for it. Before, rules carried over from YNAB
  filed new spending into categories hidden since, where no budget view showed it, and some mobile
  clients' overspending badges skip hidden categories. A row someone puts in a hidden category in
  Actual before the curator's next run is also sent to review.
- When such a row is answered, each rule that sent it to the hidden category (Actual's payee-id
  rules included) is pointed at the answer, so the payee's next row lands right at import.
- `GET /v1/rules` marks each rule with `categoryHidden`. `GET /v1/review` rows carry
  `reviewReason`, the logged reason the row is in review (e.g. `category Needs / Dentist (hidden)
  is hidden`).
- Rows carry `payeeId` internally, the id Actual's own rules match on.

## 0.1.4 — leave categories out of reports

- New option `REPORT_EXCLUDE_CATEGORIES` (app option `report_exclude_categories`): category labels
  or ids, comma-separated. The spend, income and compare reports skip those categories in every
  cut (category, group, tag) and in their totals, and name them in an `excluded` field. Use it for
  one-off money, such as a house purchase, that would swamp a monthly total. `/v1/transactions`
  still finds the rows. A name that matches no category is logged once and ignored.

## 0.1.3 — date ranges honour `to`

- `/v1/transactions` and the spend, income and compare reports ignored the end of a date range:
  Actual's query language kept only `$gte` from `{ date: { $gte, $lte } }`. A range now runs from
  `from` to `to` inclusive. Before, every report ran from `from` to the newest row, so a
  "June to August" total included September onwards, and a page of transactions for January
  started with the newest rows.

## 0.1.2 — reviewSince on /v1/review rows

- Each `/v1/review` row carries `reviewSince`: when it was put in review, from the decision log
  (`null` if the log has no such decision).
- Rule bootstrap: a YNAB payee named after the memo (a standing order shown as its recipient)
  becomes a rule on the generic payee Actual imports it under (`הוראת-קבע`) plus the name in the
  memo. Before, it became a rule on the recipient's name, which never matched.

## 0.1.1

- Home Assistant app: default host port 8507 instead of 5007, which the Traccar app holds. The
  port inside the container stays 5007.

## 0.1.0 — unreleased

First release.

- Curator run every 15 minutes: sync, settle answered `#review` rows into rules, apply the
  curator's own payee rules to backlog rows, classify the rest, write category + tags + `#auto`
  (or `#review`), promote repeated confident answers to rules, sync again.
- `reviewPayees` in the vocabulary: rows from these payees (PAYBOX, BIT in the example) always go
  to `#review` unless a rule already categorized them.
- Classifiers: `openrouter-jev` (default), `anthropic`, `openai-compatible`.
- Decision log (`$DATA_DIR/decisions/YYYY-MM.jsonl`) written before every write.
- HTTP API under `/v1` with bearer auth, documented in `openapi.yaml`.
- Alerts by Telegram and/or Home Assistant persistent notification after an hour of failed runs.
- YNAB rule bootstrap script.
- Docker image (`linux/amd64`, `linux/arm64`) and Home Assistant app (`actual_curator/`).
