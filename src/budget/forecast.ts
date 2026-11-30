// The plan month by month for the next twelve months: what the money already in the budget plus the income the plan
// expects leaves at the end of each month. All amounts are minor units. Assumption: every month funds its plan in full.
import type { CuratorRow } from '../actual/types.ts';
import { expectedIn, sourceActive } from './calendar.ts';
import { addMonths } from './dates.ts';
import { incomeStatus } from './events.ts';
import { lineIds } from './ledger.ts';
import { plannedAmount } from './propose.ts';
import { availableNow, type RunwayNote } from './runway.ts';
import type { CategoryMonth, IncomeSource, MonthSnapshot, MonthTotals, Plan, PlanCategory } from './types.ts';

/** The months after the current one that the forecast covers. */
export const FORECAST_MONTHS = 12;

/** The three complete months before `month` that income averages are taken over. */
export const averagedMonthList = (month: string): string[] => [-3, -2, -1].map(n => addMonths(month, n));

/**
 * The planned amount of one line for each of the `n` months after `month`. It assumes `month` ends funded at plan with
 * nothing more spent. A set-aside gives its share each month up to `due`, each share on top of what the earlier ones
 * saved, then 0.
 */
export function lineSchedule(c: PlanCategory, cat: CategoryMonth, month: string, n: number): number[] {
  const months = Array.from({ length: n }, (_, i) => addMonths(month, i + 1));
  if (c.kind !== 'setaside') return months.map(m => plannedAmount(c, cat, m));
  let carry = cat.balance + Math.max(0, plannedAmount(c, cat, month) - cat.budgeted);
  return months.map(m => {
    if (m > c.due!) return 0;
    const p = plannedAmount(c, { ...cat, balance: carry, budgeted: 0, spent: 0 }, m);
    carry += p;
    return p;
  });
}

export type ForecastInput = {
  plan: Plan; snap: MonthSnapshot; totals: MonthTotals;
  currentRows: CuratorRow[]; offbudget: Set<string>;
  /** The three-month average of each counted source, by name; null when there is not enough history. */
  averages: Map<string, number> | null;
  /** Money already set aside for purchases this year. */
  yearEarmarks: number;
};

export type ForecastMonth = {
  month: string;
  income: { sources: { source: string; amount: number; fixedTransfer: boolean }[]; total: number; fixedTransfer: number };
  planned: number; setAsides: number; earmarks: number; extra: number;
  end: number; endWithoutTransfer: number; short: boolean;
};
export type Run = {
  months: ForecastMonth[];
  lowest: { month: string; end: number }; lowestWithoutTransfer: { month: string; end: number };
  firstShortMonth: string | null;
};
export type Forecast = {
  month: string;
  start: { carryOverOut: number; negativeBalances: number; stillNeeded: number; available: number };
  base: Run; low: Run | null; lowUnavailable: 'not_enough_history' | null;
  /** The plan's reserve in minor units, or null. */
  floor: number | null;
  notes: RunwayNote[];
};

export function forecast(i: ForecastInput, extra?: { month: string; amount: number }): Forecast {
  const { plan, snap, totals, currentRows, offbudget, averages, yearEarmarks } = i;
  const month = snap.month;
  const start = availableNow(plan, snap, totals);
  const ids = lineIds(plan);
  const byId = new Map(snap.categories.map(c => [c.id, c]));
  const lines = plan.categories.filter(c => ids.has(c.categoryId)).map(c => ({ c, cat: byId.get(c.categoryId)! }));
  const schedule = (setaside: boolean) => {
    const sums = new Array<number>(FORECAST_MONTHS).fill(0);
    for (const { c, cat } of lines) {
      if ((c.kind === 'setaside') !== setaside) continue;
      lineSchedule(c, cat, month, FORECAST_MONTHS).forEach((p, k) => { sums[k]! += p; });
    }
    return sums;
  };
  const planned = schedule(false);
  const setAsides = schedule(true);
  // This month: only the sources with nothing landed yet add money; what landed is already in `available`.
  const { landed, expected } = incomeStatus(plan, month, currentRows.filter(r => !offbudget.has(r.account)));
  const waiting = new Set(expected);
  // A fixed transfer that landed this month is inside `available` only when Actual counts it: a deposit in an income
  // category. One with no category, or in another category, is outside Actual's income total, so it is not taken out.
  const incomeIds = new Set(snap.categories.filter(c => c.isIncome).map(c => c.id));
  const categoryOf = new Map(currentRows.map(r => [r.id, r.category]));
  const landedTransfer = landed
    .filter(l => l.source.fixedTransfer && incomeIds.has(categoryOf.get(l.row.id) ?? ''))
    .reduce((sum, l) => sum + l.row.amount, 0);

  /** `cap` limits what a source brings in a month; the low run caps an always-active source at its average. */
  const run = (cap: (s: IncomeSource, amount: number) => number): Run => {
    let end = start.available;
    let endWithoutTransfer = start.available - landedTransfer;
    const months: ForecastMonth[] = [];
    for (let k = 0; k <= FORECAST_MONTHS; k++) {
      const m = addMonths(month, k);
      const sources = plan.incomeSources
        .filter(s => (k === 0 ? waiting.has(s) : sourceActive(s, m)))
        .map(s => ({ s, amount: cap(s, expectedIn(s, m)) }));
      const total = sources.reduce((sum, x) => sum + x.amount, 0);
      const transfer = sources.filter(x => x.s.fixedTransfer).reduce((sum, x) => sum + x.amount, 0);
      const out = k === 0 ? 0 : planned[k - 1]!;
      const saved = k === 0 ? 0 : setAsides[k - 1]!;
      const earmarks = k === 0 ? yearEarmarks : 0;
      const spare = extra !== undefined && extra.month === m ? extra.amount : 0;
      end += total - out - saved - earmarks - spare;
      endWithoutTransfer += total - transfer - out - saved - earmarks - spare;
      months.push({ month: m, income: { sources: sources.map(x => ({ source: x.s.name, amount: x.amount, fixedTransfer: x.s.fixedTransfer === true })),
        total, fixedTransfer: transfer }, planned: out, setAsides: saved, earmarks, extra: spare, end, endWithoutTransfer, short: end < 0 });
    }
    const lowestOf = (key: 'end' | 'endWithoutTransfer') => {
      const low = months.reduce((a, b) => (b[key] < a[key] ? b : a));
      return { month: low.month, end: low[key] };
    };
    return { months, lowest: lowestOf('end'), lowestWithoutTransfer: lowestOf('endWithoutTransfer'),
      firstShortMonth: months.find(x => x.short)?.month ?? null };
  };

  // A source limited to some months, or one that was not active in all three averaged months, has an average that says
  // nothing about what it brings when it is due (a March-only bonus averages 0 or a third), so it keeps its expected amount.
  const averaged = averagedMonthList(month);
  const capped = (s: IncomeSource) => !s.fixedTransfer && s.months === undefined && averaged.every(m => sourceActive(s, m));
  const base = run((_, amount) => amount);
  const low = averages === null ? null
    : run((s, amount) => (capped(s) ? Math.min(amount, averages.get(s.name) ?? amount) : amount));

  const notes: RunwayNote[] = [
    { effect: 'always', text: 'Income after today is expected, not landed: it counts in the month the plan expects it.' },
    { effect: 'always', text: 'Every month is assumed to fund its plan in full.' },
    { effect: 'less', text: "Spending outside the plan's lines is not included." },
  ];
  if (lines.some(l => l.cat.balance > 0)) notes.push({ effect: 'longer', text: 'Money already in category balances is not counted.' });
  notes.push({ effect: 'always', text: 'Savings outside Actual are not counted.' });

  return { month, start, base, low, lowUnavailable: low === null ? 'not_enough_history' : null,
    floor: plan.floor === undefined ? null : Math.round(plan.floor * 100), notes };
}
