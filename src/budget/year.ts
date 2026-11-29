// The year so far and the rest of it: per plan line, what the year plans, what was budgeted and spent to date, and what
// is left; income against the plan. All amounts are minor units. Months after the current one are the plan's schedule, which
// assumes every month is funded at plan.
import type { CuratorRow } from '../actual/types.ts';
import { expectedIn } from './calendar.ts';
import { lineIds, lineMonth, summarize } from './ledger.ts';
import { plannedAmount } from './propose.ts';
import { sourceTotals } from './runway.ts';
import type { CategoryMonth, Kind, MonthSnapshot, MonthTotals, Plan } from './types.ts';

/** A purchase money is set aside for. Task 4 (earmarks) owns the stored record; the year view only carries it through. */
export type OpenEarmarkView = { id: string; label: string; month: string; amount: number };

export type YearInput = {
  plan: Plan; year: string; current: string;
  /** The months that have data (up to the current one), each with Actual's snapshot, totals and every row of that month. */
  data: Map<string, { snap: MonthSnapshot; totals: MonthTotals; rows: CuratorRow[] }>;
  /** Each line's planned amount for the months after `current` (see `lineSchedule`), by category id then month. */
  schedule: Map<string, Map<string, number>>;
  /** Line labels by category id; a category that is not a line has none. */
  labels: Map<string, string>;
  offbudget: Set<string>;
  earmarks: OpenEarmarkView[];
};

export type YearLine = { categoryId: string; label: string; kind: Kind; planned: number; budgetedToDate: number; spentToDate: number; left: number };
export type YearView = {
  year: string;
  /** True when the year holds the current month or a later one. */
  partial: boolean;
  lines: YearLine[];
  outside: { spentToDate: number };
  income: { source: string; fixedTransfer: boolean; planned: number; toDate: number }[];
  totals: { planned: number; budgetedToDate: number; spentToDate: number; left: number; incomePlanned: number; incomeToDate: number; plannedGap: number };
  months: { month: string; planned: number; budgeted: number | null; spent: number | null; incomePlanned: number; incomeLanded: number | null }[];
  missingMonths: string[];
  earmarks: OpenEarmarkView[];
  notes: string[];
};

export const YEAR_NOTE = 'Planned amounts after this month assume each month is funded at plan. '
  + "Only applies and moves made through the curator change these figures; outside the plan's lines is one combined figure.";

const sum = (xs: number[]): number => xs.reduce((s, x) => s + x, 0);

export function yearView(i: YearInput): YearView {
  const { plan, year, current, data, schedule, labels, offbudget } = i;
  const months = Array.from({ length: 12 }, (_, k) => `${year}-${String(k + 1).padStart(2, '0')}`);
  // A month after the current one has no data yet and is not missing: the plan covers it.
  const hasData = (m: string): boolean => m <= current && data.has(m);
  const missingMonths = months.filter(m => m <= current && !data.has(m));
  const dataMonths = months.filter(hasData);
  const ids = lineIds(plan);
  const lines = plan.categories.filter(c => ids.has(c.categoryId));

  const plannedIn = (c: Plan['categories'][number], m: string): number => {
    if (m > current) return schedule.get(c.categoryId)?.get(m) ?? 0;
    const d = data.get(m);
    if (!d) return 0;
    const cat: CategoryMonth = d.snap.categories.find(x => x.id === c.categoryId)
      ?? { id: c.categoryId, label: '', hidden: false, isIncome: false, budgeted: 0, spent: 0, balance: 0 };
    return plannedAmount(c, cat, m);
  };

  const planned = new Map(lines.map(c => [c.categoryId, months.map(m => plannedIn(c, m))]));
  const yearLines: YearLine[] = lines.map(c => {
    const budgetedToDate = sum(dataMonths.map(m => lineMonth(data.get(m)!.snap, c.categoryId).budgeted));
    const spentToDate = sum(dataMonths.map(m => lineMonth(data.get(m)!.snap, c.categoryId).spent));
    const total = sum(planned.get(c.categoryId)!);
    return { categoryId: c.categoryId, label: labels.get(c.categoryId) ?? '', kind: c.kind, planned: total, budgetedToDate, spentToDate, left: total - spentToDate };
  });

  const landedBy = new Map(dataMonths.map(m => [m, sourceTotals(plan, data.get(m)!.rows, offbudget)]));
  const income = plan.incomeSources.map((s, k) => ({
    source: s.name, fixedTransfer: s.fixedTransfer === true,
    planned: sum(months.map(m => expectedIn(s, m))),
    toDate: sum(dataMonths.map(m => landedBy.get(m)![k]!.amount)),
  }));

  const monthRows = months.map((m, k) => {
    const d = hasData(m) ? data.get(m)! : null;
    return { month: m, planned: sum(lines.map(c => planned.get(c.categoryId)![k]!)),
      budgeted: d && sum(lines.map(c => lineMonth(d.snap, c.categoryId).budgeted)),
      spent: d && sum(lines.map(c => lineMonth(d.snap, c.categoryId).spent)),
      incomePlanned: sum(plan.incomeSources.map(s => expectedIn(s, m))),
      incomeLanded: d && sum(landedBy.get(m)!.map(t => t.amount)) };
  });

  const totals = { planned: sum(yearLines.map(l => l.planned)), budgetedToDate: sum(yearLines.map(l => l.budgetedToDate)),
    spentToDate: sum(yearLines.map(l => l.spentToDate)), incomePlanned: sum(income.map(s => s.planned)), incomeToDate: sum(income.map(s => s.toDate)) };
  return {
    year, partial: year >= current.slice(0, 4), lines: yearLines,
    outside: { spentToDate: sum(dataMonths.map(m => summarize(plan, data.get(m)!.snap, data.get(m)!.totals).spent.outside)) },
    income,
    totals: { ...totals, left: totals.planned - totals.spentToDate, plannedGap: totals.planned - totals.incomePlanned },
    months: monthRows, missingMonths, earmarks: i.earmarks, notes: [YEAR_NOTE],
  };
}
