import { z } from 'zod';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'expected YYYY-MM');

/** Shekels with at most 2 decimals. `multipleOf(0.01)` is float-fragile, so compare in agorot. */
export const hasAgorotPrecision = (x: number): boolean => Math.abs(Math.round(x * 100) - x * 100) < 1e-6;

const calendarMonth = z.enum(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']);
export type CalendarMonth = z.output<typeof calendarMonth>;

type Strictness = 'lenient' | 'strict';

/** The plan schema. The strict form refuses unknown keys (a typo in a saved plan must not be silently dropped). */
function buildPlanSchema(mode: Strictness) {
  const obj = <T extends z.ZodRawShape>(shape: T) => (mode === 'strict' ? z.strictObject(shape) : z.object(shape));

  const categorySchema = obj({
    categoryId: z.string().min(1),
    kind: z.enum(['fixed', 'variable', 'setaside', 'excluded']),
    priority: z.number().int(),
    /** Shekels per month (fixed, variable). */
    amount: z.number().nonnegative().optional(),
    /** Fixed and variable only: shekels in that calendar month instead of `amount`. */
    byMonth: z.partialRecord(calendarMonth, z.number().nonnegative()).optional(),
    /** Fixed and variable only: the first and last month the line counts (inclusive). */
    from: month.optional(),
    until: month.optional(),
    /** Shekels to reach by `due` (setaside). */
    target: z.number().nonnegative().optional(),
    due: month.optional(),
    protected: z.boolean().optional(),
    note: z.string().optional(),
  });

  const incomeSourceSchema = obj({
    name: z.string().min(1),
    payee: z.string().min(1),
    expectedAmount: z.number().nonnegative(),
    expectedDay: z.number().int().min(1).max(31),
    fixedTransfer: z.boolean().optional(),
    /** Actual account id. When set, only deposits in that account count as this source landing. */
    account: z.string().min(1).optional(),
    /** The first and last month the source is expected (inclusive). */
    from: month.optional(),
    until: month.optional(),
    /** The calendar months the source is expected in; every month when absent. */
    months: z.array(calendarMonth).min(1).refine(m => new Set(m).size === m.length, 'months must be unique').optional(),
  });

  const thresholdsSchema = obj({
    watchPct: z.number().default(15),
    watchMin: z.number().default(150),
    offPct: z.number().default(10),
    projectFromDay: z.number().int().min(1).max(31).default(7),
  });

  /** Shekel fields stay shekels in the stored plan (human-edited); the engine converts to minor units. */
  return obj({
    /** A v1 plan parses to v2: that is the migration. The file on disk is rewritten by the next PUT. */
    version: z.union([z.literal(1), z.literal(2)]).transform(() => 2 as const),
    categories: z.array(categorySchema),
    incomeSources: z.array(incomeSourceSchema),
    thresholds: thresholdsSchema.default(() => thresholdsSchema.parse({})),
    /** Shekels the household wants to keep in reserve; none unless set. */
    floor: z.number().nonnegative().refine(hasAgorotPrecision, 'at most 2 decimals').optional(),
  }).superRefine((plan, ctx) => {
    const seen = new Set<string>();
    const order = (path: (string | number)[], from?: string, until?: string) => {
      if (from !== undefined && until !== undefined && from > until) ctx.addIssue({ code: 'custom', path: [...path, 'from'], message: 'from must not be after until' });
    };
    plan.categories.forEach((c, i) => {
      const issue = (key: string, message: string) => ctx.addIssue({ code: 'custom', path: ['categories', i, key], message });
      if (seen.has(c.categoryId)) issue('categoryId', `duplicate categoryId ${c.categoryId}`);
      seen.add(c.categoryId);
      if (c.kind === 'fixed' || c.kind === 'variable') {
        if (c.amount === undefined) issue('amount', `${c.kind} needs amount`);
        order(['categories', i], c.from, c.until);
      } else {
        for (const key of ['byMonth', 'from', 'until'] as const) {
          if (c[key] !== undefined) issue(key, `${key} is for fixed and variable lines only`);
        }
        if (c.kind === 'setaside') {
          if (c.target === undefined) issue('target', 'setaside needs target');
          if (c.due === undefined) issue('due', 'setaside needs due');
        } else if (c.amount !== undefined || c.target !== undefined || c.due !== undefined) {
          issue('kind', 'excluded takes no amount, target or due');
        }
      }
    });
    plan.incomeSources.forEach((s, i) => order(['incomeSources', i], s.from, s.until));
  });
}

export const planSchema = buildPlanSchema('lenient');
/** What `PUT /plan` validates with: the same schema, but an unknown key at the plan, a category or a source is refused. */
export const planInputSchema = buildPlanSchema('strict');

export type Plan = z.output<typeof planSchema>;
export type PlanInput = z.input<typeof planSchema>;
export type PlanCategory = Plan['categories'][number];
export type Kind = PlanCategory['kind'];
export type IncomeSource = Plan['incomeSources'][number];
export type Thresholds = Plan['thresholds'];

/** All amounts in minor units. */
export type CategoryMonth = {
  id: string; label: string; hidden: boolean; isIncome: boolean;
  /** Rollover overspending: a negative balance stays in the category instead of leaving next month's To budget. */
  carryover?: boolean;
  budgeted: number; spent: number /* <= 0 */; balance: number;
};
/** Actual's own totals for one month. `budgeted` and `spent` are positive in the normal case. */
export type MonthTotals = {
  carryOverIn: number; income: number; lastMonthOverspent: number; budgeted: number; spent: number; toBudget: number;
};
export type MonthSnapshot = { month: string; toBudget: number; categories: CategoryMonth[] };

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

/**
 * Money set aside for one purchase so a yes is not promised twice. `amount` is minor units. A `line` earmark lowers one
 * category's balance; a `year` earmark comes out of the year's forecast. It is open until it is closed or `expires`
 * (the last day it holds, inclusive).
 */
export const earmarkSchema = z.object({
  earmarkId: z.string().regex(/^em-[0-9a-f]{10}$/),
  createdAt: z.string().min(1),
  amount: z.number().int().positive(),
  label: z.string().min(1),
  categoryId: z.string().min(1).nullable(),
  source: z.enum(['line', 'year']),
  by: z.string().min(1),
  expires: isoDay,
  closed: z.object({ at: z.string().min(1), by: z.string().min(1), reason: z.enum(['bought', 'cancelled']) }).optional(),
});
export type Earmark = z.output<typeof earmarkSchema>;
