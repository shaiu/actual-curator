// "Can we afford this?" as one deterministic verdict. The ladder stops at the first rung that holds:
//   envelope: the line already holds the money (current month, with a line);
//   move: other lines have slack that covers the rest (current month, with a line);
//   year: the forecast stays at or above the plan's floor with the cost taken out of its month.
// Earmarks are money already promised to an earlier yes, so a second yes never counts the same money. All amounts are minor units.
import { randomBytes } from 'node:crypto';
import type { CuratorRow } from '../actual/types.ts';
import { addMonths } from './dates.ts';
import { FORECAST_MONTHS, forecast, type ForecastInput } from './forecast.ts';
import { lineIds } from './ledger.ts';
import { type Move, pace, slackOf, takeFromSlack } from './pace.ts';
import type { Earmark, MonthSnapshot, MonthTotals, Plan } from './types.ts';

/** `em-` and ten random hex digits. */
export const newEarmarkId = (): string => `em-${randomBytes(5).toString('hex')}`;

/** Earmarks that still hold: not closed, and `expires` (the last day) is today or later. Dates are 'YYYY-MM-DD' in Jerusalem. */
export const openEarmarks = (list: Earmark[], today: string): Earmark[] => list.filter(e => e.closed === undefined && e.expires >= today);

/** What a reader is shown of an open earmark. `line` is the line's label, or null for a year earmark or a category that is not a line. */
export type OpenEarmarkView = { earmarkId: string; label: string; amount: number; line: string | null; source: 'line' | 'year'; expires: string };

/** The labels of the plan's lines by id. An excluded or unplanned category is not in it, so its name never reaches an answer. */
export const lineLabels = (plan: Plan, snap: MonthSnapshot): Map<string, string> => {
  const ids = lineIds(plan);
  return new Map(snap.categories.filter(c => ids.has(c.id)).map(c => [c.id, c.label]));
};

export const earmarkViews = (open: Earmark[], labels: Map<string, string>): OpenEarmarkView[] =>
  open.map(e => ({ earmarkId: e.earmarkId, label: e.label, amount: e.amount,
    line: e.categoryId === null ? null : labels.get(e.categoryId) ?? null, source: e.source, expires: e.expires }));

/** Money earmarked against the year, which comes out of the forecast's first month. */
export const yearEarmarked = (open: Earmark[]): number => open.filter(e => e.source === 'year').reduce((s, e) => s + e.amount, 0);

/** The money open line earmarks hold, by category. Year earmarks hold no line's money. */
export function heldByLine(open: Earmark[]): Map<string, number> {
  const held = new Map<string, number>();
  for (const e of open) if (e.source === 'line' && e.categoryId !== null) held.set(e.categoryId, (held.get(e.categoryId) ?? 0) + e.amount);
  return held;
}

/** Each open line earmark lowers its category's balance. Year earmarks do not touch a line. */
export function withEarmarks(snap: MonthSnapshot, open: Earmark[]): MonthSnapshot {
  const held = heldByLine(open);
  return { ...snap, categories: snap.categories.map(c => (held.has(c.id) ? { ...c, balance: c.balance - held.get(c.id)! } : c)) };
}

export type AffordInput = {
  plan: Plan; snap: MonthSnapshot; totals: MonthTotals; today: string;
  currentRows: CuratorRow[]; offbudget: Set<string>; averages: Map<string, number> | null;
  /** Open earmarks only (see `openEarmarks`). */
  earmarks: Earmark[];
  amount: number; month: string; categoryId: string | null;
};

export type Affordance = {
  verdict: 'yes' | 'no' | 'unknown';
  rung: 'envelope' | 'move' | 'year' | 'none';
  status: 'covered' | 'no_floor' | 'not_covered';
  amount: number; month: string;
  /**
   * The line's figures after earmarks, when the cost is this month's and has a line. `leftAfter` is the line's final
   * state: after the purchase (envelope), after the moves into it and the purchase (move), or null when the year
   * funds part of the cost (see `year.fromLine`).
   */
  line: { categoryId: string; label: string; available: number; leftAfter: number | null } | null;
  /** Only when the move rung is the one that holds. */
  moves: Move[];
  /** Only when the year rung ran. */
  year: {
    lowest: { month: string; end: number }; lowestWithout: { month: string; end: number };
    alreadyBelowFloor: boolean; floor: number | null; room: number | null;
    /** Expected income, not landed, the base run counts from this month up to the lowest month, by source. */
    reliesOn: { source: string; amount: number }[];
    atLowIncome: boolean | null; withoutTransfer: boolean | null;
    /** What the line gave toward the cost; the rest came from the year. */
    fromLine: number;
  } | null;
  /** How much of the cost the year does not cover; set only for a no. */
  uncovered: number | null;
  earmarks: OpenEarmarkView[];
  notes: string[];
};

export const LATER_MONTH_NOTE = 'A cost in a later month is planned as a set-aside line, not earmarked.';

export function afford(i: AffordInput): Affordance {
  const { plan, snap, amount, month, categoryId } = i;
  if (month < snap.month || month > addMonths(snap.month, FORECAST_MONTHS)) {
    throw new Error(`month ${month} is outside ${snap.month} to ${addMonths(snap.month, FORECAST_MONTHS)}`);
  }
  const labels = lineLabels(plan, snap);
  if (categoryId !== null && !labels.has(categoryId)) throw new Error(`${categoryId} is not a line`);
  const earmarks = earmarkViews(i.earmarks, labels);
  const notes: string[] = [];
  if (month > snap.month) notes.push(LATER_MONTH_NOTE);
  else if (categoryId === null) notes.push('No line was given, so only the year was checked.');

  const done = (a: Pick<Affordance, 'verdict' | 'rung' | 'status'> & Partial<Affordance>): Affordance =>
    ({ amount, month, line: null, moves: [], year: null, uncovered: null, earmarks, notes, ...a });

  let line: Affordance['line'] = null;
  let free = 0;
  if (categoryId !== null && month === snap.month) {
    const earmarked = withEarmarks(snap, i.earmarks);
    free = earmarked.categories.find(c => c.id === categoryId)!.balance;
    const label = labels.get(categoryId)!;
    line = { categoryId, label, available: free, leftAfter: null };
    if (free >= amount) return done({ verdict: 'yes', rung: 'envelope', status: 'covered', line: { ...line, leftAfter: free - amount } });
    const slack = slackOf(plan, pace(plan, earmarked, i.today), categoryId);
    const moves = takeFromSlack(slack, amount - free, { id: categoryId, label }, labels);
    const moved = moves.reduce((s, m) => s + m.amount, 0);
    if (moved >= amount - free) return done({ verdict: 'yes', rung: 'move', status: 'covered', line: { ...line, leftAfter: free + moved - amount }, moves });
  }

  // The line's own money goes first; only what it cannot hold is asked of the year. A line earmark never reaches the forecast.
  const fromLine = line === null ? 0 : Math.max(0, free);
  const extra = amount - fromLine;
  const input: ForecastInput = { plan, snap, totals: i.totals, currentRows: i.currentRows, offbudget: i.offbudget, averages: i.averages,
    yearEarmarks: yearEarmarked(i.earmarks) };
  const withCost = forecast(input, { month, amount: extra });
  const without = forecast(input);
  const { floor } = withCost;
  const lowest = withCost.base.lowest;
  const reliance = new Map<string, number>();
  for (const m of withCost.base.months) {
    if (m.month > lowest.month) break;
    for (const s of m.income.sources) reliance.set(s.source, (reliance.get(s.source) ?? 0) + s.amount);
  }
  const year: NonNullable<Affordance['year']> = {
    lowest, lowestWithout: without.base.lowest,
    alreadyBelowFloor: floor !== null && without.base.lowest.end < floor,
    floor, room: floor === null ? null : lowest.end - floor,
    reliesOn: [...reliance].filter(([, a]) => a !== 0).map(([source, a]) => ({ source, amount: a })),
    atLowIncome: floor === null || withCost.low === null ? null : withCost.low.lowest.end >= floor,
    withoutTransfer: floor === null ? null : withCost.base.lowestWithoutTransfer.end >= floor,
    fromLine,
  };
  notes.push(...withCost.notes.map(n => n.text));
  if (floor === null) return done({ verdict: 'unknown', rung: 'year', status: 'no_floor', line, year });
  if (lowest.end >= floor) return done({ verdict: 'yes', rung: 'year', status: 'covered', line, year });
  return done({ verdict: 'no', rung: 'none', status: 'not_covered', line, year, uncovered: Math.min(extra, floor - lowest.end) });
}
