// Which months a plan line or income source counts in. One definition, used by planned amounts, income and events.
import type { IncomeSource, PlanCategory } from './types.ts';

const inRange = (x: { from?: string | undefined; until?: string | undefined }, month: string): boolean =>
  (x.from === undefined || month >= x.from) && (x.until === undefined || month <= x.until);

/** Whether a plan line counts in `month` ('YYYY-MM'): within its from/until months, inclusive. */
export const lineActive = (c: PlanCategory, month: string): boolean => inRange(c, month);

/** Whether an income source is expected in `month`: within its from/until months, and in its `months` when it names any. */
export const sourceActive = (s: IncomeSource, month: string): boolean =>
  inRange(s, month) && (s.months === undefined || s.months.some(m => m === month.slice(5, 7)));

/** What the plan expects of a source in `month`, in minor units; 0 when the source is not active then. */
export const expectedIn = (s: IncomeSource, month: string): number =>
  sourceActive(s, month) ? Math.round(s.expectedAmount * 100) : 0;
