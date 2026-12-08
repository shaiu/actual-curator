# Changelog

## 0.8.5

- The advisor can ask for this month's summary and history without naming the month.
- An error about a wrong month, period or date now names that setting.

## 0.8.4

- The advisor can say where this month's budget came from, step by step: what carried in, what came in, last month's
  overspending, and what went to the plan's lines, adding up to what is left.
- Each runway estimate comes with its own notes, so the advisor can say what the plan-amount estimate leaves out.

## 0.8.3

- The budget page shows how the money the lines held splits into this month's budget and what carried over from
  earlier months, and says the pace counts this month's budget only. When the carried money still covers spending
  that runs faster than expected, the pace line is grey instead of amber.
- 0.8.2 was never published; this release includes it.

## 0.8.2

- The budget page says plainly whether spending is running faster or slower than expected, and explains a negative
  amount of money without a job instead of calling it a cushion.

## 0.8.1

- The budget page no longer says a category outside the plan still needs covering after it was covered.

## 0.8.0

- A past month's overspending can now be covered from that month's own unassigned money, so old months stop showing red.
  Later months do not change. The budget page shows the cover for a past month.

## 0.7.0

- The plan can give a line a different amount in named months, a first and a last month, and a floor. Saved plans
  keep working unchanged.
- A forecast of the next 12 months, a view of the whole year per line, and one answer to "can we afford this":
  from the line, by moving money from other lines, or from the year's room above the floor.
- A yes can be set aside so the same money is not promised twice. Set-aside money cannot be moved away.
- Before updating, keep the backup Home Assistant offers: a plan saved after this update cannot be read by 0.6.x.

## 0.6.3

- The estimate now says when money is left in any spending category, not only in the planned ones.
- Categories you excluded are left out of the "other income" figure.
- The budget history no longer words a budget update as if money moved from outside the plan.

## 0.6.2

- The estimate of how long the plan lasts is now also given at the income your plan expects, next to the one based on
  recent income.

## 0.6.1

- The estimate of how long the plan lasts now says when an income source has recently brought in noticeably more or less
  than the plan expects, and which way that moves the estimate.

## 0.6.0

- The budget advisor can now read a month's totals, how the budget changed over past months, account balances and
  recent transfers, and an estimate of how long the current plan can last. These only read; nothing in your budget
  changes.

## 0.5.0

- A payee can be marked "always review" (a store that sells many kinds of things): its rules are removed and its
  transactions always wait for a person to categorize them.

## 0.4.1

- Fewer false alarms: a category spent exactly to its budget now reads "used up" instead of "off pace".
- Overspending in a category that is not in the plan is now announced.

## 0.4.0

- `/budget`: tap a line's name to see what went out of it this month, transaction by transaction.

## 0.3.4

- `/budget`: the "Not in the plan" note now says what happened: the money was paid this month without
  a budget, so until it is covered this month's free money looks bigger than it is.

## 0.3.3

- `/budget` shows a "Not in the plan" section: categories with spending this month that the plan does
  not track, with what was spent and the balance. Overspending there comes out of next month, so it
  is no longer invisible. Categories left out of the plan on purpose are listed apart, collapsed.

## 0.3.2

- A proposal now covers every overspent planned line back to zero from money that has no job yet,
  even past the line's planned amount. The overspend is already gone; leaving it uncovered only
  moves it into next month.
- A move between lines is suggested only for what unassigned money cannot cover.
- `/budget` explains its top numbers in one line each, and what red and amber mean.

## 0.3.1

- `/budget`: each line is measured against what it held this month, money carried over from earlier
  months included, so a line that spends last month's leftover no longer shows a full bar over ₪0.
  Empty lines are left out. Suggested moves show only when no proposal is giving money, and read
  "Gas ← Phone ₪80" instead of a scrambled sentence. Category names no longer reorder Hebrew text.

## 0.3.0

- New page, `/budget`: the month's budget on one phone-sized page, Hebrew by default, behind the same
  Cloudflare Access sign-in as `/money`. At the top, what is left for day-to-day spending and whether
  you are ahead of or behind today's pace. Then a bar per day-to-day line with a mark for where
  spending should be by today, the fixed bills (paid or still due), the advisor's current proposal
  line by line, and the income that has arrived or is still expected. It only reads; approving a
  proposal still happens in the finance chat.

## 0.2.1

- A budget plan whose income source names an account by its name, or by an account that is off
  budget or closed, is refused with the list of valid account ids. Before, such a source never
  matched any deposit, with no error.
- A proposal no longer counts money that covers this month's overspending against what is free for
  later months, so one approval funds the month fully instead of leaving money unassigned.

## 0.2.0

- New monthly budget: the app can now work out how to fund each category for the month, apply it in
  Actual after you approve, move money between categories, and tell you what is off pace. All the
  numbers come from code, not from the model. There are no new options.

## 0.1.6

- New **/money** page: this month's spending in plain words, in Hebrew or English, for your phone.
  It opens only through Cloudflare Access; set the two Access options to turn it on.

## 0.1.5

- Spending is never filed into a hidden category. Such a row goes to review instead, and your
  answer also fixes the rule that sent it there.

## 0.1.4

- New option **Leave out of reports**: categories the spend, income and compare reports skip, such
  as a one-off house purchase. The transactions stay searchable.

## 0.1.3

- Reports and transaction lists now stop at the end date you ask for. Before, they ran to the
  newest transaction.

## 0.1.2

- `/v1/review` rows now say when they were put in review (`reviewSince`).

## 0.1.1

- The HTTP API's default host port is now 8507. 5007 collided with the Traccar app, which holds
  many ports in the 5000 range, so the app failed to start with "port 5007 is already in use".
  If you changed the port under **Network**, your setting is kept. If you use the default, update
  any assistant or script that called port 5007 on your Home Assistant host.

## 0.1.0

First release.

- Every 15 minutes: apply your rules, classify what no rule covers, write category, tags and
  `#auto`, or `#review` when unsure.
- Your answers to `#review` rows become rules. Repeated confident answers for a payee become rules
  too, except for payment apps and standing orders.
- `reviewPayees` (PAYBOX, BIT in the example vocabulary) always go to `#review` until a rule covers
  the recipient.
- Starts in dry run. HTTP API on port 5007 for assistants and scripts.
