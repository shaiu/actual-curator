import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { BudgetWriteUnconfirmedError } from '../actual/store.ts';
import type { CuratorRow } from '../actual/types.ts';
import { afford, earmarkViews, heldByLine, lineLabels, newEarmarkId, openEarmarks, yearEarmarked } from '../budget/afford.ts';
import { addMonths, currentMonth, daysInMonth, jerusalemToday, monthsBetween, previousMonth } from '../budget/dates.ts';
import { buildEvents, type BudgetEvent, type IncomeRow, incomeStatus } from '../budget/events.ts';
import { dataMonth, funding, lineChanges, lineIds, lineMonth, summarize, uncategorized } from '../budget/ledger.ts';
import { dailyPace, type DailyPace, type Move, offPlan, type OffPlanLine, pace, type PaceLine, suggestMoves } from '../budget/pace.ts';
import { availableFor, checkAccounts, checkPlan, fundingShortfall, overspendOf, PlanError, type Proposal, propose, proposalId, proposeCover } from '../budget/propose.ts';
import { averagedMonthList, forecast, lineSchedule } from '../budget/forecast.ts';
import { countedSources, runway, sourceAverages } from '../budget/runway.ts';
import { yearView } from '../budget/year.ts';
import { type Earmark, hasAgorotPrecision, type MonthSnapshot, type Plan, planInputSchema } from '../budget/types.ts';
import { ApiError } from './errors.ts';
import { money } from './format.ts';
import type { ApiDeps } from './app.ts';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'expected YYYY-MM');
/** Shekels with at most 2 decimals (`hasAgorotPrecision` lives with the plan schema). */
const shekels = z.number().refine(hasAgorotPrecision, 'at most 2 decimals');
const toMinor = (shekel: number) => Math.round(shekel * 100);
const who = z.string().trim().min(1);

const putPlanBody = z.object({ plan: planInputSchema, by: who, why: who });
const applyBody = z.object({
  month: monthSchema, proposalId: z.string().min(1),
  amounts: z.record(z.string().min(1), shekels.refine(x => x >= 0, 'must be >= 0'))
    .refine(a => Object.keys(a).length > 0, 'needs at least one category'), approvedBy: who,
});
const moveBody = z.object({
  month: monthSchema, from: z.string().min(1), to: z.string().min(1),
  amount: shekels.refine(x => x > 0, 'must be > 0'), approvedBy: who,
});
const ackBody = z.object({ ids: z.array(z.string().min(1)) });
const positive = shekels.refine(x => x > 0 && Number.isSafeInteger(Math.round(x * 100)), 'must be > 0');
const earmarkBody = z.object({
  amount: positive, label: z.string().trim().min(1).max(80), categoryId: z.string().min(1).nullable(), source: z.enum(['line', 'year']),
  moves: z.array(z.object({ from: z.string().min(1), to: z.string().min(1), amount: positive })).default([]),
  by: who, expires: z.string().optional(),
});
const closeBody = z.object({ by: who, reason: z.enum(['bought', 'cancelled']) });
/** An earmark holds from today to at most this many days on; with no `expires` it holds this many. */
const EARMARK_DEFAULT_DAYS = 14;
const EARMARK_MAX_DAYS = 31;
const NO_LONGER_FITS = 'the budget changed since this was offered; ask again';

const HISTORY_MONTHS = 6;
const HISTORY_NOTE = "Only applies and moves made through the curator have a change record; edits made in Actual's own screen do not.";

const planAmounts = (plan: Plan): number[] => [
  ...plan.categories.flatMap(c => [c.amount, c.target, ...Object.values(c.byMonth ?? {})]),
  ...plan.incomeSources.map(s => s.expectedAmount),
  plan.floor,
].filter((x): x is number => x !== undefined);

const moneyPace = (l: PaceLine) => ({ ...l, budgeted: money(l.budgeted), spent: money(l.spent), balance: money(l.balance),
  expectedByToday: money(l.expectedByToday), projected: money(l.projected) });
const moneyDaily = (d: DailyPace) => ({ ...d, held: money(d.held), budgeted: money(d.budgeted), carriedIn: money(d.carriedIn),
  spent: money(d.spent), left: money(d.left), expectedByToday: money(d.expectedByToday), gap: money(d.gap) });
const moneyMove = (m: Move) => ({ ...m, amount: money(m.amount) });
const moneyOff = (l: OffPlanLine) => ({ ...l, spent: money(l.spent), balance: money(l.balance) });
const moneyEvent = (e: BudgetEvent) =>
  e.kind === 'income' ? { ...e, amount: money(e.amount) } : e.kind === 'unplanned' ? { ...e, balance: money(e.balance) } : e;

export const day30Before = (today: string): string => dayBefore(today, 30);
const addDay = (date: string): string => dayBefore(date, -1);
const dayBefore = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) - days * 864e5).toISOString().slice(0, 10);
/** Read the latest from the Actual server before reading local state; never decide on stale data. */
export const freshSync = async (store: ApiDeps['store']): Promise<void> => {
  try { await store.sync(); } catch (e) {
    throw new ApiError(503, 'sync_failed', `could not sync with the Actual server: ${(e as Error).message}`);
  }
};
/** A list that is summed or shown whole must not be a full page: it may be cut short. */
export const ROW_LIMIT = 5000;
export const wholeList = <T>(rows: T[], what: string): T[] => {
  if (rows.length >= ROW_LIMIT) {
    throw new ApiError(400, 'too_many_rows', `${what} has ${ROW_LIMIT} or more transactions; the list would be cut short`);
  }
  return rows;
};
/** How far ahead of a month its later months are scanned for carried-over To budget. */
const LOOKAHEAD_MONTHS = 12;
/** Income events look back this many days from today, so a deposit near a month boundary is not lost. */
const INCOME_WINDOW_DAYS = 35;
/** Days into the next month a past month's rows are read (covers a due date spilling over a 28-day February). */
const GRACE_DAYS = 6;

/** A proposal with every amount as money(): the shape both modes answer with. */
const moneyProposal = (p: Proposal) => ({ ...p, available: money(p.available), proposed: money(p.proposed),
  remaining: money(p.remaining), coversOverspend: money(p.coversOverspend),
  lines: p.lines.map(l => ({ ...l, planned: money(l.planned), budgeted: money(l.budgeted),
    propose: money(l.propose), unfunded: money(l.unfunded), covers: money(l.covers) })) });

export function registerBudgetRoutes(app: Hono, deps: ApiDeps, now: () => Date): void {
  const { store, budget } = deps;
  const g = '/budget';

  // Serializes read -> validate -> write -> journal for apply and move. Not the store's lock: setBudgeted takes that one.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };

  const body = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> =>
    schema.parse(await c.req.json().catch(() => ({})));
  const monthParam = (c: Context): string => monthSchema.parse(c.req.query('month') ?? currentMonth(now()));
  const isPast = (month: string): boolean => month < currentMonth(now());
  /** Past months take only a cover (see proposeCover); every other write is for this month or later. */
  const writable = (month: string): void => {
    if (isPast(month)) throw new ApiError(400, 'past_month', `${month} is in the past; it only takes a cover of its overspending`);
  };
  const needPlan = (): Plan => {
    const plan = budget.plan();
    if (!plan) throw new PlanError('no_plan', 'No budget plan saved yet; PUT /v1/budget/plan first');
    return plan;
  };
  /** A fresh snapshot checked against the saved plan: the starting point of every month-bound route. */
  const load = async (month: string): Promise<{ plan: Plan; snap: MonthSnapshot }> => {
    const plan = needPlan();
    const snap = await store.budgetMonth(month);
    checkPlan(plan, snap);
    if (plan.incomeSources.some(s => s.account !== undefined)) checkAccounts(plan, await store.accounts());
    return { plan, snap };
  };
  /** Deposit candidates from on-budget accounts only: income "landed" means money in the budget. */
  const incomeRows = async (ranges: [from: string, to: string][]): Promise<IncomeRow[]> => {
    const off = new Set((await store.accounts()).filter(a => a.offbudget).map(a => a.id));
    // Merge ranges that overlap or touch; one query per merged range, so a far-past month never drags a huge span through the row limit.
    const merged: [string, string][] = [];
    for (const [f, t] of [...ranges].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))) {
      const last = merged.at(-1);
      if (last && f <= addDay(last[1])) last[1] = t > last[1] ? t : last[1];
      else merged.push([f, t]);
    }
    const out = new Map<string, IncomeRow>();
    for (const [from, to] of merged) {
      for (const r of await store.transactions({ from, to, limit: 5000 })) {
        if (off.has(r.account)) continue;
        out.set(r.id, { id: r.id, date: r.date, amount: r.amount, account: r.account, payee: r.payee,
          importedPayee: r.importedPayee, transferId: r.transferId });
      }
    }
    return [...out.values()];
  };
  const monthRange = (month: string): [string, string] => [`${month}-01`, `${month}-${daysInMonth(month)}`];
  const monthRows = (month: string) => incomeRows([monthRange(month)]);
  /** Every row of a month, or a refusal when the list would be cut short. */
  const monthRowsAll = async (month: string): Promise<CuratorRow[]> => {
    const [from, to] = monthRange(month);
    return wholeList(await store.transactions({ from, to, limit: ROW_LIMIT }), month);
  };
  const offBudgetIds = async () => new Set((await store.accounts()).filter(a => a.offbudget).map(a => a.id));
  const uncategorizedOf = async (month: string, off: Set<string>) => {
    const u = uncategorized(await monthRowsAll(month), off);
    return { in: money(u.in), out: money(u.out) };
  };
  /**
   * toBudget of every later month Actual has data for (up to a year ahead), in month order. A later month's To budget
   * includes this month's leftover, so what is free to give this month is the minimum across all of them.
   */
  const laterMonthsToBudget = async (month: string): Promise<{ month: string; toBudget: number }[]> => {
    const last = addMonths(month, LOOKAHEAD_MONTHS);
    const months = (await store.budgetMonths()).filter(m => m > month && m <= last).sort();
    const out: { month: string; toBudget: number }[] = [];
    for (const m of months) out.push({ month: m, toBudget: (await store.budgetMonth(m)).toBudget });
    return out;
  };
  const laterToBudgets = async (month: string): Promise<number[]> => (await laterMonthsToBudget(month)).map(l => l.toBudget);
  /** The write may have landed even though Actual did not confirm it: leave a trace (one entry per change), then surface the error. */
  const guardedWrite = async (month: string, amounts: Record<string, number>, entry: object | object[]): Promise<void> => {
    try { await store.setBudgeted(month, amounts); } catch (e) {
      if (e instanceof BudgetWriteUnconfirmedError) {
        for (const x of Array.isArray(entry) ? entry : [entry]) budget.journal({ ...x, outcome: 'unconfirmed' }, now());
      }
      throw e;
    }
  };
  /** Push to the Actual server now; a failure only delays it to the next run's sync. */
  const push = () => store.sync().catch(e => console.error(`sync after budget write failed: ${(e as Error).message}`));

  /**
   * Apply in a past month: only a cover of that month's overspending, out of its own To budget. Each amount is at
   * most the category's overspend (a rollover, excluded, hidden or income category has none to cover), and the total
   * at most the month's To budget, so no later month changes (see proposeCover).
   */
  const applyCover = async (b: z.output<typeof applyBody>, plan: Plan, snap: MonthSnapshot) => {
    const byId = new Map(snap.categories.map(x => [x.id, x]));
    const excluded = new Set(plan.categories.filter(x => x.kind === 'excluded').map(x => x.categoryId));
    const coverable = (id: string) => {
      const cat = byId.get(id);
      return cat && !cat.hidden && !cat.isIncome && !excluded.has(id) && overspendOf(cat) > 0 ? cat : undefined;
    };
    const bad = Object.keys(b.amounts).filter(id => !coverable(id));
    if (bad.length) {
      throw new ApiError(400, 'bad_category', `${b.month} is in the past; only overspent categories can be covered there: ${bad.join(', ')}`);
    }
    if (b.proposalId !== proposalId(snap)) {
      throw new ApiError(409, 'stale_proposal', 'To budget or a budgeted amount changed since the proposal; propose again');
    }
    const added = Object.entries(b.amounts).map(([id, shekel]) => ({ cat: byId.get(id)!, added: toMinor(shekel) }));
    const over = added.filter(a => a.added > overspendOf(a.cat));
    if (over.length) {
      throw new ApiError(400, 'over_cover', `in a past month a category takes at most its overspend: ${over
        .map(a => `${a.cat.label} ${money(overspendOf(a.cat)).formatted}`).join(', ')}`);
    }
    const total = added.reduce((s, a) => s + a.added, 0);
    if (total > Math.max(0, snap.toBudget)) {
      throw new ApiError(400, 'over_available', `covers ${money(total).formatted} but ${b.month} has only ${money(Math.max(0, snap.toBudget)).formatted} to budget`);
    }
    const absolute = Object.fromEntries(added.map(a => [a.cat.id, a.cat.budgeted + a.added]));
    const entry = { op: 'cover', month: b.month, approvedBy: b.approvedBy, amounts: absolute, added: Object.fromEntries(added.map(a => [a.cat.id, a.added])) };
    await guardedWrite(b.month, absolute, entry);
    budget.journal(entry, now());
    await push();
    return { month: b.month,
      applied: added.map(a => ({ categoryId: a.cat.id, label: a.cat.label, added: money(a.added), budgeted: money(a.cat.budgeted + a.added) })),
      toBudget: money(snap.toBudget - total) };
  };

  app.get(`${g}/plan`, c => c.json({ plan: budget.plan() }));

  app.put(`${g}/plan`, async c => {
    const b = await body(c, putPlanBody);
    const bad = planAmounts(b.plan).filter(x => !hasAgorotPrecision(x));
    if (bad.length) throw new ApiError(400, 'bad_request', `plan amounts need at most 2 decimals: ${bad.join(', ')}`);
    checkPlan(b.plan, await store.budgetMonth(currentMonth(now())));
    if (b.plan.incomeSources.some(s => s.account !== undefined)) checkAccounts(b.plan, await store.accounts());
    budget.savePlan(b.plan, { by: b.by, why: b.why }, now());
    return c.json({ plan: b.plan });
  });

  app.get(`${g}/propose`, async c => {
    const month = monthParam(c);
    await freshSync(store);
    const { plan, snap } = await load(month);
    // A past month gets a cover-only proposal: nothing is funded there except its own overspending.
    if (isPast(month)) return c.json({ proposal: moneyProposal(proposeCover(plan, snap)), landed: [], expected: [], excludedSpentLastMonth: money(0) });
    const later = await laterMonthsToBudget(month);
    const p = propose(plan, snap, later.map(l => l.toBudget));
    // Where `available` comes from: this month's own To budget, or a later month whose To budget is lower (it already
    // counts this month's leftover). Ausie once quoted the first while the page showed the second (2026-12-04).
    const lowest = later.reduce<{ month: string; toBudget: number } | null>((lo, l) => (lo === null || l.toBudget < lo.toBudget ? l : lo), null);
    const availableFrom = {
      thisMonthToBudget: money(snap.toBudget),
      limitedBy: lowest !== null && lowest.toBudget < snap.toBudget ? { month: lowest.month, toBudget: money(lowest.toBudget) } : null,
    };
    const { landed, expected } = incomeStatus(plan, month, await monthRows(month));
    // Actual throws "No budget exists for month" before its earliest month; that just means nothing was spent.
    const prev = await store.budgetMonth(previousMonth(month)).catch((e: unknown) => {
      if (e instanceof Error && e.message.includes('No budget exists for month')) return null;
      throw e;
    });
    const excluded = new Set(plan.categories.filter(x => x.kind === 'excluded').map(x => x.categoryId));
    const excludedSpent = (prev?.categories ?? []).filter(x => excluded.has(x.id)).reduce((s, x) => s - x.spent, 0);
    return c.json({
      proposal: moneyProposal(p),
      availableFrom,
      landed: landed.map(l => ({ source: l.source.name, amount: money(l.row.amount), date: l.row.date })),
      expected: expected.map(s => ({ source: s.name, expectedDay: s.expectedDay })),
      excludedSpentLastMonth: money(excludedSpent),
    });
  });

  app.post(`${g}/apply`, c => exclusive(async () => {
    const b = await body(c, applyBody);
    await freshSync(store);
    const { plan, snap } = await load(b.month);
    if (isPast(b.month)) return c.json(await applyCover(b, plan, snap));
    const later = await laterToBudgets(b.month);
    const byId = new Map(snap.categories.map(x => [x.id, x]));
    const excluded = new Set(plan.categories.filter(x => x.kind === 'excluded').map(x => x.categoryId));
    const bad = Object.keys(b.amounts).filter(id => {
      const cat = byId.get(id);
      return !cat || cat.hidden || cat.isIncome || excluded.has(id);
    });
    if (bad.length) {
      throw new ApiError(400, 'bad_category', `not fundable (unknown, excluded, income or hidden): ${bad.join(', ')}`);
    }
    if (b.proposalId !== proposalId(snap, later)) {
      throw new ApiError(409, 'stale_proposal', 'To budget or a budgeted amount changed since the proposal; propose again');
    }
    const added = Object.entries(b.amounts).map(([id, shekel]) => ({ cat: byId.get(id)!, added: toMinor(shekel) }));
    const total = added.reduce((s, a) => s + a.added, 0);
    const short = fundingShortfall(snap, later, added);
    if (short.now > 0 || short.later > 0) {
      throw new ApiError(400, 'over_available', `adds ${money(total).formatted} but only ${money(availableFor(snap, later)).formatted} is available`
        + ` beyond covering this month's overspending (short ${money(Math.max(short.now, short.later)).formatted})`);
    }
    const absolute = Object.fromEntries(added.map(a => [a.cat.id, a.cat.budgeted + a.added]));
    const entry = { op: 'apply', month: b.month, approvedBy: b.approvedBy, amounts: absolute, added: Object.fromEntries(added.map(a => [a.cat.id, a.added])) };
    await guardedWrite(b.month, absolute, entry);
    budget.journal(entry, now());
    await push();
    return c.json({ month: b.month,
      applied: added.map(a => ({ categoryId: a.cat.id, label: a.cat.label, added: money(a.added), budgeted: money(a.cat.budgeted + a.added) })),
      toBudget: money(snap.toBudget - total) });
  }));

  app.post(`${g}/move`, c => exclusive(async () => {
    const b = await body(c, moveBody);
    writable(b.month);
    await freshSync(store);
    const { plan, snap } = await load(b.month);
    const byId = new Map(snap.categories.map(x => [x.id, x]));
    const planOf = new Map(plan.categories.map(x => [x.categoryId, x]));
    const usable = (id: string) => {
      const cat = byId.get(id);
      return cat && !cat.hidden && !cat.isIncome && planOf.get(id)?.kind !== 'excluded' ? cat : undefined;
    };
    const from = byId.get(b.from);
    if (!from || from.hidden || from.isIncome) throw new ApiError(400, 'bad_category', `unknown source category ${b.from}`);
    const fromPlan = planOf.get(b.from);
    if (!fromPlan) {
      throw new ApiError(400, 'protected_source', `${from.label} is not in the plan and cannot fund moves; add it to the plan first`);
    }
    if (fromPlan.protected || fromPlan.kind === 'excluded') {
      throw new ApiError(400, 'protected_source', `${from.label} is ${fromPlan.kind === 'excluded' ? 'excluded' : 'protected'} and cannot fund moves`);
    }
    const to = usable(b.to);
    if (!to) throw new ApiError(400, 'bad_category', `destination ${b.to} is unknown, excluded, income or hidden`);
    if (from.id === to.id) throw new ApiError(400, 'bad_request', 'from and to are the same category');
    const amount = toMinor(b.amount);
    if (amount > from.balance) {
      throw new ApiError(400, 'insufficient_balance', `${from.label} holds ${money(from.balance).formatted}, cannot move ${money(amount).formatted}`);
    }
    // The source is a plan line here, so naming the earmarks on it shows nothing about an excluded category.
    const earmarked = openNow().filter(e => e.source === 'line' && e.categoryId === from.id);
    const held = earmarked.reduce((s, e) => s + e.amount, 0);
    if (amount > from.balance - held) {
      throw new ApiError(409, 'earmarked', `${from.label} holds ${money(from.balance).formatted}, of which ${money(held).formatted} is earmarked`
        + ` (${earmarked.map(e => e.label).join(', ')}); at most ${money(from.balance - held).formatted} can move`);
    }
    const amounts = { [from.id]: from.budgeted - amount, [to.id]: to.budgeted + amount };
    const entry = { op: 'move', month: b.month, approvedBy: b.approvedBy, from: from.id, to: to.id, amount, amounts };
    await guardedWrite(b.month, amounts, entry);
    budget.journal(entry, now());
    await push();
    const out = (cat: typeof from, delta: number) => ({ id: cat.id, label: cat.label,
      budgeted: money(cat.budgeted + delta), balance: money(cat.balance + delta) });
    return c.json({ month: b.month, from: out(from, -amount), to: out(to, amount) });
  }));

  app.get(`${g}/summary`, async c => {
    const month = monthSchema.parse(c.req.query('month'));
    await freshSync(store);
    const current = currentMonth(now());
    const { plan } = await load(current);
    if (!dataMonth(month, await store.firstTransactionMonth(), current)) {
      throw new ApiError(404, 'no_data', `no budget data for ${month}`);
    }
    const s = summarize(plan, await store.budgetMonth(month), await store.monthTotals(month));
    const split = (x: typeof s.budgeted) => ({ lines: money(x.lines), outside: money(x.outside), total: money(x.total) });
    const f = funding(s);
    return c.json({ month, partial: month === current, carryOverIn: money(s.carryOverIn), income: money(s.income),
      lastMonthOverspent: money(s.lastMonthOverspent), budgeted: split(s.budgeted), spent: split(s.spent),
      toBudget: money(s.toBudget), heldForNextMonth: money(s.heldForNextMonth), carryOverOut: money(s.carryOverOut),
      funding: { linesAboveIncome: money(f.linesAboveIncome), steps: f.steps.map(x => ({ ...x, amount: money(x.amount) })),
        leftOver: money(f.leftOver) },
      uncategorized: await uncategorizedOf(month, await offBudgetIds()) });
  });

  app.get(`${g}/history`, async c => {
    const month = monthSchema.parse(c.req.query('month'));
    const only = c.req.query('categoryId');
    await freshSync(store);
    const current = currentMonth(now());
    const { plan, snap: live } = await load(current);
    const ids = lineIds(plan);
    // One refusal for excluded, unplanned and unknown ids, so the answer never says which an id is.
    if (only !== undefined && !ids.has(only)) throw new ApiError(400, 'bad_category', 'not a line of this budget');
    const labels = new Map(live.categories.filter(x => ids.has(x.id)).map(x => [x.id, x.label]));
    const shown = only === undefined ? [...ids] : [only];
    const first = await store.firstTransactionMonth();
    const off = await offBudgetIds();
    const journal = budget.writes();
    const months = [];
    const missingMonths: string[] = [];
    for (const m of Array.from({ length: HISTORY_MONTHS }, (_, i) => addMonths(month, i + 1 - HISTORY_MONTHS))) {
      if (!dataMonth(m, first, current)) {
        missingMonths.push(m);
        continue;
      }
      const snap = await store.budgetMonth(m);
      const before = previousMonth(m);
      const prev = dataMonth(before, first, current) ? await store.budgetMonth(before) : null;
      const lines = shown.map(id => {
        const budgeted = lineMonth(snap, id).budgeted;
        return { categoryId: id, label: labels.get(id)!, budgeted: money(budgeted),
          change: prev ? money(budgeted - lineMonth(prev, id).budgeted) : null };
      });
      const changes = lineChanges(journal, labels, m, only)
        .map(e => ({ ...e, lines: e.lines.map(l => ({ label: l.label, change: money(l.change) })) }));
      const head = { month: m, partial: m === current, firstMonth: m === first, lines };
      if (only !== undefined) {
        months.push({ ...head, changes });
        continue;
      }
      const { budgeted } = summarize(plan, snap, await store.monthTotals(m));
      months.push({ ...head, outside: money(budgeted.outside), total: money(budgeted.total),
        uncategorized: await uncategorizedOf(m, off), changes });
    }
    return c.json({ months, missingMonths, note: HISTORY_NOTE });
  });

  /** The three complete months before `month`, oldest first, with their rows; null when the data does not reach back that far. */
  const averagedMonths = async (month: string): Promise<{ month: string; rows: CuratorRow[] }[] | null> => {
    const averaged = averagedMonthList(month);
    // The month of the first transaction may be partial, so it is never averaged.
    const first = await store.firstTransactionMonth();
    if (first === null || first >= averaged[0]!) return null;
    const past = [];
    for (const m of averaged) past.push({ month: m, rows: await monthRowsAll(m) });
    return past;
  };

  app.get(`${g}/runway`, async c => {
    await freshSync(store);
    const month = currentMonth(now());
    const { plan, snap } = await load(month);
    if (!countedSources(plan).length) {
      throw new ApiError(409, 'no_income_sources', 'the plan has no income source that is not a fixed transfer');
    }
    const past = await averagedMonths(month);
    if (!past) throw new ApiError(409, 'not_enough_history', `needs three complete months of data before ${month}`);
    const r = runway({ plan, snap, totals: await store.monthTotals(month), past, currentRows: await monthRowsAll(month),
      offbudget: await offBudgetIds() });
    const noteMoney = (notes: typeof r.notes) =>
      notes.map(({ amount, ...n }) => ({ ...n, ...(amount === undefined ? {} : { amount: money(amount) }) }));
    return c.json({ ...r, monthlyPlan: money(r.monthlyPlan),
      atPlan: { ...r.atPlan, income: money(r.atPlan.income), gap: money(r.atPlan.gap),
        sources: r.atPlan.sources.map(s => ({ ...s, amount: money(s.amount) })), notes: noteMoney(r.atPlan.notes) },
      plannedLines: r.plannedLines.map(l => ({ ...l, monthly: money(l.monthly) })), averageIncome: money(r.averageIncome),
      incomeMonths: r.incomeMonths.map(x => ({ month: x.month, regular: x.regular.map(s => ({ ...s, amount: money(s.amount) })),
        regularTotal: money(x.regularTotal), other: money(x.other) })),
      gap: money(r.gap), available: money(r.available),
      carryOver: { carryOverOut: money(r.carryOver.carryOverOut), negativeBalances: money(r.carryOver.negativeBalances),
        stillNeeded: money(r.carryOver.stillNeeded) },
      shortfall: r.shortfall === null ? null : money(r.shortfall),
      notes: noteMoney(r.notes) });
  });

  /** The inputs the forecast and afford share: this month's rows, the income averages and the open earmarks. */
  const forecastBase = async (month: string, snap: MonthSnapshot, plan: Plan) => {
    const off = await offBudgetIds();
    const past = await averagedMonths(month);
    const incomeIds = new Set(snap.categories.filter(x => x.isIncome).map(x => x.id));
    return { plan, snap, totals: await store.monthTotals(month), currentRows: await monthRowsAll(month), offbudget: off,
      averages: past ? sourceAverages(plan, past, incomeIds, off) : null };
  };
  const openNow = () => openEarmarks(budget.earmarks(), jerusalemToday(now()));

  app.get(`${g}/forecast`, async c => {
    await freshSync(store);
    const month = currentMonth(now());
    const { plan, snap } = await load(month);
    const f = forecast({ ...await forecastBase(month, snap, plan), yearEarmarks: yearEarmarked(openNow()) });
    const moneyRun = (r: typeof f.base) => ({
      months: r.months.map(x => ({ ...x,
        income: { sources: x.income.sources.map(s => ({ ...s, amount: money(s.amount) })), total: money(x.income.total),
          fixedTransfer: money(x.income.fixedTransfer) },
        planned: money(x.planned), setAsides: money(x.setAsides), earmarks: money(x.earmarks), extra: money(x.extra),
        end: money(x.end), endWithoutTransfer: money(x.endWithoutTransfer) })),
      lowest: { ...r.lowest, end: money(r.lowest.end) },
      lowestWithoutTransfer: { ...r.lowestWithoutTransfer, end: money(r.lowestWithoutTransfer.end) },
      firstShortMonth: r.firstShortMonth });
    return c.json({ month: f.month,
      start: { carryOverOut: money(f.start.carryOverOut), negativeBalances: money(f.start.negativeBalances),
        stillNeeded: money(f.start.stillNeeded), available: money(f.start.available) },
      base: moneyRun(f.base), low: f.low && moneyRun(f.low), lowUnavailable: f.lowUnavailable,
      floor: f.floor === null ? null : money(f.floor), notes: f.notes });
  });

  app.get(`${g}/year`, async c => {
    const current = currentMonth(now());
    const asked = c.req.query('year') ?? current.slice(0, 4);
    const bad = () => new ApiError(400, 'bad_year', `year must be a four-digit year from the first transaction's year to ${Number(current.slice(0, 4)) + 1}`);
    if (!/^\d{4}$/.test(asked)) throw bad();
    await freshSync(store);
    const { plan, snap } = await load(current);
    const first = await store.firstTransactionMonth();
    if (asked < (first ?? current).slice(0, 4) || asked > String(Number(current.slice(0, 4)) + 1)) throw bad();
    const off = await offBudgetIds();
    const data = new Map<string, { snap: MonthSnapshot; totals: Awaited<ReturnType<typeof store.monthTotals>>; rows: CuratorRow[] }>();
    for (let k = 1; k <= 12; k++) {
      const m = `${asked}-${String(k).padStart(2, '0')}`;
      if (!dataMonth(m, first, current)) continue;
      data.set(m, { snap: m === current ? snap : await store.budgetMonth(m), totals: await store.monthTotals(m), rows: await monthRowsAll(m) });
    }
    // Months after the current one come from the current snapshot, each funded at plan; only this year's months are kept.
    const ahead = monthsBetween(current, `${asked}-12`) - 1;
    const byId = new Map(snap.categories.map(x => [x.id, x]));
    const ids = lineIds(plan);
    const schedule = new Map<string, Map<string, number>>();
    if (ahead > 0) {
      for (const pc of plan.categories.filter(x => ids.has(x.categoryId))) {
        const amounts = lineSchedule(pc, byId.get(pc.categoryId)!, current, ahead);
        schedule.set(pc.categoryId, new Map(amounts.map((a, k) => [addMonths(current, k + 1), a] as const).filter(([m]) => m.startsWith(asked))));
      }
    }
    const labels = new Map(snap.categories.filter(x => ids.has(x.id)).map(x => [x.id, x.label]));
    const y = yearView({ plan, year: asked, current, data, schedule, labels, offbudget: off, earmarks: earmarkViews(openNow(), labels) });
    return c.json({ year: y.year, partial: y.partial,
      lines: y.lines.map(l => ({ ...l, planned: money(l.planned), budgetedToDate: money(l.budgetedToDate), spentToDate: money(l.spentToDate), left: money(l.left) })),
      outside: { spentToDate: money(y.outside.spentToDate) },
      income: y.income.map(s => ({ ...s, planned: money(s.planned), toDate: money(s.toDate) })),
      totals: Object.fromEntries(Object.entries(y.totals).map(([k, v]) => [k, money(v)])),
      months: y.months.map(x => ({ month: x.month, planned: money(x.planned), budgeted: x.budgeted === null ? null : money(x.budgeted),
        spent: x.spent === null ? null : money(x.spent), incomePlanned: money(x.incomePlanned),
        incomeLanded: x.incomeLanded === null ? null : money(x.incomeLanded) })),
      missingMonths: y.missingMonths, earmarks: y.earmarks.map(e => ({ ...e, amount: money(e.amount) })), notes: y.notes });
  });

  const affordQuery = (c: Context) => {
    const raw = c.req.query('amount');
    const shekel = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
    if (!Number.isFinite(shekel) || shekel <= 0 || !hasAgorotPrecision(shekel) || !Number.isSafeInteger(toMinor(shekel))) {
      throw new ApiError(400, 'bad_request', 'amount: shekels greater than 0 with at most 2 decimals');
    }
    const current = currentMonth(now());
    const month = c.req.query('month') ?? current;
    if (!monthSchema.safeParse(month).success || month < current || month > addMonths(current, 12)) {
      throw new ApiError(400, 'bad_month', `month must be YYYY-MM from ${current} to ${addMonths(current, 12)}`);
    }
    return { amount: toMinor(shekel), month, categoryId: c.req.query('categoryId') ?? null };
  };

  app.get(`${g}/afford`, async c => {
    const q = affordQuery(c);
    await freshSync(store);
    const month = currentMonth(now());
    const { plan, snap } = await load(month);
    // One refusal for excluded, unplanned and unknown ids, so the answer never says which an id is.
    if (q.categoryId !== null && !lineIds(plan).has(q.categoryId)) throw new ApiError(400, 'bad_category', 'not a line of this budget');
    const a = afford({ ...await forecastBase(month, snap, plan), today: jerusalemToday(now()), earmarks: openNow(), ...q });
    return c.json({ verdict: a.verdict, rung: a.rung, status: a.status, amount: money(a.amount), month: a.month,
      line: a.line && { ...a.line, available: money(a.line.available), leftAfter: a.line.leftAfter === null ? null : money(a.line.leftAfter) },
      moves: a.moves.map(moneyMove),
      year: a.year && { ...a.year, lowest: { ...a.year.lowest, end: money(a.year.lowest.end) },
        lowestWithout: { ...a.year.lowestWithout, end: money(a.year.lowestWithout.end) },
        floor: a.year.floor === null ? null : money(a.year.floor), room: a.year.room === null ? null : money(a.year.room),
        reliesOn: a.year.reliesOn.map(r => ({ ...r, amount: money(r.amount) })), fromLine: money(a.year.fromLine) },
      uncovered: a.uncovered === null ? null : money(a.uncovered),
      earmarks: a.earmarks.map(e => ({ ...e, amount: money(e.amount) })), notes: a.notes });
  });

  /** One refusal for excluded, unplanned and unknown ids, so the answer never says which an id is. */
  const needLine = (plan: Plan, categoryId: string | null): void => {
    if (categoryId !== null && !lineIds(plan).has(categoryId)) throw new ApiError(400, 'bad_category', 'not a line of this budget');
  };
  const earmarkExpiry = (asked: string | undefined, today: string): string => {
    const bad = () => new ApiError(400, 'bad_request', `expires: a date from ${today} to ${dayBefore(today, -EARMARK_MAX_DAYS)} as YYYY-MM-DD`);
    if (asked === undefined) return dayBefore(today, -EARMARK_DEFAULT_DAYS);
    const real = /^\d{4}-\d{2}-\d{2}$/.test(asked) && new Date(`${asked}T00:00:00Z`).toISOString().slice(0, 10) === asked;
    if (!real || asked < today || asked > dayBefore(today, -EARMARK_MAX_DAYS)) throw bad();
    return asked;
  };
  type Leg = { from: string; to: string; amount: number };
  const moveKey = (x: Leg) => `${x.from}|${x.to}|${x.amount}`;
  const sameMoves = (posted: Leg[], fresh: Leg[]): boolean => {
    const a = posted.map(moveKey).sort();
    const b = fresh.map(moveKey).sort();
    return a.length === b.length && a.every((k, i) => k === b[i]);
  };
  const moneyEarmark = (e: ReturnType<typeof earmarkViews>[number]) => ({ ...e, amount: money(e.amount) });

  // The yes is decided again here, under the write lock, against the earmarks already saved: two people who previewed the
  // same spare money cannot both get a yes. Any difference from what was offered is a 409, never a partial write.
  app.post(`${g}/earmarks`, c => exclusive(async () => {
    const b = await body(c, earmarkBody);
    needLine(needPlan(), b.categoryId);
    if (b.source === 'line' ? b.categoryId === null : b.categoryId !== null) {
      throw new ApiError(400, 'bad_request', b.source === 'line' ? 'a line earmark needs a categoryId' : 'a year earmark takes categoryId null');
    }
    const today = jerusalemToday(now());
    const expires = earmarkExpiry(b.expires, today);
    await freshSync(store);
    const month = currentMonth(now());
    const { plan, snap } = await load(month);
    needLine(plan, b.categoryId);
    const saved = budget.earmarks();
    const amount = toMinor(b.amount);
    const posted = b.moves.map(x => ({ from: x.from, to: x.to, amount: toMinor(x.amount) }));
    const a = afford({ ...await forecastBase(month, snap, plan), today, earmarks: openEarmarks(saved, today), amount, month, categoryId: b.categoryId });
    const accepted = b.source === 'year'
      ? posted.length === 0 && a.rung === 'year' && a.status === 'covered'
      : posted.length === 0 ? a.rung === 'envelope' : a.rung === 'move' && sameMoves(posted, a.moves);
    if (!accepted) throw new ApiError(409, 'no_longer_fits', NO_LONGER_FITS);

    const byId = new Map(snap.categories.map(x => [x.id, x]));
    const delta = new Map<string, number>();
    for (const x of posted) {
      delta.set(x.from, (delta.get(x.from) ?? 0) - x.amount);
      delta.set(x.to, (delta.get(x.to) ?? 0) + x.amount);
    }
    const amounts = Object.fromEntries([...delta].map(([id, d]) => [id, byId.get(id)!.budgeted + d]));
    const earmark: Earmark = { earmarkId: newEarmarkId(), createdAt: now().toISOString(), amount, label: b.label, categoryId: b.categoryId,
      source: b.source, by: b.by, expires };
    const entries = posted.map(x => ({ op: 'move', month, approvedBy: b.by, from: x.from, to: x.to, amount: x.amount,
      amounts: { [x.from]: amounts[x.from]!, [x.to]: amounts[x.to]! }, earmarkId: earmark.earmarkId }));
    if (posted.length) {
      await guardedWrite(month, amounts, entries);
      for (const e of entries) budget.journal(e, now());
    }
    budget.saveEarmarks([...saved, earmark]);
    await push();
    const balance = new Map(snap.categories.map(x => [x.id, x.balance]));
    const shown = posted.map(x => {
      balance.set(x.from, balance.get(x.from)! - x.amount);
      balance.set(x.to, balance.get(x.to)! + x.amount);
      return { from: { label: byId.get(x.from)!.label, balance: money(balance.get(x.from)!) },
        to: { label: byId.get(x.to)!.label, balance: money(balance.get(x.to)!) }, amount: money(x.amount) };
    });
    return c.json({ earmark: moneyEarmark(earmarkViews([earmark], lineLabels(plan, snap))[0]!), moves: shown });
  }));

  // Closing frees the money again. It writes nothing to Actual, and an expired earmark can still be closed.
  app.post(`${g}/earmarks/:id/close`, c => exclusive(async () => {
    const b = await body(c, closeBody);
    const saved = budget.earmarks();
    const found = saved.find(e => e.earmarkId === c.req.param('id'));
    if (!found) throw new ApiError(404, 'no_earmark', 'no earmark with that id');
    if (found.closed) throw new ApiError(409, 'already_closed', 'this earmark is already closed');
    // The line's label comes from the plan and a snapshot; closing never waits on the plan being current. It is built before
    // the save, and a failure leaves the line null, so a store error cannot turn a committed close into a 500.
    const plan = budget.plan();
    const labels = plan ? await store.budgetMonth(currentMonth(now())).then(snap => lineLabels(plan, snap)).catch(() => new Map<string, string>())
      : new Map<string, string>();
    const closed = { at: now().toISOString(), by: b.by, reason: b.reason };
    budget.saveEarmarks(saved.map(e => (e === found ? { ...e, closed } : e)));
    await push();
    return c.json({ earmark: { ...moneyEarmark(earmarkViews([found], labels)[0]!), closed } });
  }));

  app.get(`${g}/status`, async c => {
    const month = monthParam(c);
    await store.sync();
    const { plan, snap } = await load(month);
    const today = jerusalemToday(now());
    const lines = pace(plan, snap, today);
    // Pace statuses stay as they are (an earmark must never raise a false alert); only the slack a move may take loses what earmarks hold.
    const moves = month < currentMonth(now()) ? []
      : suggestMoves(plan, lines, today, availableFor(snap, await laterToBudgets(month)), heldByLine(openNow()));
    // Income events look 35 days back from today, plus the queried month, plus always the previous
    // month (for the transfer check). Row ids are the event ids, so overlapping windows never duplicate an event.
    // A past month also reads the first days of the next one: a late transfer landing there still settles it.
    const viewed: [string, string] = month < currentMonth(now()) ? [`${month}-01`, dayBefore(`${month}-${daysInMonth(month)}`, -GRACE_DAYS)] : monthRange(month);
    const ranges: [string, string][] = [[dayBefore(today, INCOME_WINDOW_DAYS), today], viewed];
    ranges.push(monthRange(previousMonth(month))); // a row in the first days of this month may settle the previous month's transfer instead
    const income = await incomeRows(ranges);
    const reviewIds = (await store.transactions({ from: day30Before(today), to: today, tag: 'review', limit: 10_000 })).map(r => r.id);
    const firstSaved = budget.firstSavedAt();
    const planSince = firstSaved ? jerusalemToday(firstSaved) : undefined;
    const off = offPlan(plan, snap);
    const events = buildEvents({ plan, month, today, income, lines, reviewIds, unplanned: off.unplanned, acked: budget.state().acked,
      ...(planSince ? { planSince } : {}) });
    const sum = (f: (l: PaceLine) => number) => lines.reduce((s, l) => s + f(l), 0);
    return c.json({ month, today,
      totals: { budgeted: money(sum(l => l.budgeted)), spent: money(sum(l => l.spent)), balance: money(sum(l => l.balance)) },
      daily: moneyDaily(dailyPace(lines, month === currentMonth(now()))),
      lines: lines.map(moneyPace), moves: moves.map(moneyMove), events: events.map(moneyEvent),
      unplanned: off.unplanned.map(moneyOff), excluded: off.excluded.map(moneyOff) });
  });

  app.post(`${g}/status/ack`, async c => {
    const { ids } = await body(c, ackBody);
    budget.ack(ids, now());
    return c.json({ acked: ids.length });
  });
}
