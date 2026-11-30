import { expect, test } from 'vitest';
import { forecast, lineSchedule, type ForecastInput } from '../../src/budget/forecast.ts';
import { type MonthTotals, type PlanInput, planSchema } from '../../src/budget/types.ts';
import { cat, row } from '../helpers/budget-http.ts';

const MONTH = '2026-11';
const parse = (p: Partial<PlanInput> & Pick<PlanInput, 'categories' | 'incomeSources'>) => planSchema.parse({ version: 2, ...p });
const rent = { categoryId: 'rent', kind: 'fixed', priority: 1, amount: 2800 } as const;
const salary = { name: 'Salary', payee: 'Employer', expectedAmount: 15000, expectedDay: 10 };
/** Rent is funded at plan and the carry-over out is 100000, so `available` is 100000. */
const totals: MonthTotals = { carryOverIn: 380000, income: 0, lastMonthOverspent: 0, budgeted: 280000, spent: 0, toBudget: 100000 };
const base = (over: Partial<ForecastInput> = {}, planOver: Partial<PlanInput> = {}): ForecastInput => ({
  plan: parse({ categories: [rent], incomeSources: [salary], ...planOver }),
  snap: { month: MONTH, toBudget: 100000, categories: [cat('rent', 'Needs / Rent', 280000, 0)] },
  totals, currentRows: [], offbudget: new Set(), averages: null, yearEarmarks: 0, ...over,
});

const setaside = (due: string) => parse({ categories: [{ categoryId: 'trip', kind: 'setaside', priority: 1, target: 6000, due }], incomeSources: [] })
  .categories[0]!;

test('a set-aside gives its share each month up to due, then 0', () => {
  const c = setaside('2027-04');
  const share = lineSchedule(c, cat('trip', 'Trip', 0, 0), MONTH, 6);
  expect(share).toEqual([100000, 100000, 100000, 100000, 100000, 0]);
  // Month 0's share plus the scheduled months reach the target.
  expect(100000 + share.reduce((s, x) => s + x, 0)).toBe(600000);
});

test('a set-aside counts what the month still adds to a line already funded below plan', () => {
  const c = setaside('2027-04');
  // 100000 already budgeted: the balance of 100000 carries in, so month 0 adds nothing more.
  const share = lineSchedule(c, cat('trip', 'Trip', 100000, 0), MONTH, 6);
  expect(share.reduce((s, x) => s + x, 0)).toBe(500000);
});

test('a variable line uses its month amount from byMonth', () => {
  const c = parse({ categories: [{ categoryId: 'v', kind: 'variable', priority: 1, amount: 500, byMonth: { '07': 3000 } }], incomeSources: [] }).categories[0]!;
  expect(lineSchedule(c, cat('v', 'V', 0, 0), '2027-05', 3)).toEqual([50000, 300000, 50000]);
});

test('a line with an until month stops there', () => {
  const c = parse({ categories: [{ ...rent, until: '2026-12' }], incomeSources: [] }).categories[0]!;
  expect(lineSchedule(c, cat('rent', 'R', 0, 0), MONTH, 3)).toEqual([280000, 0, 0]);
});

test('month 0 starts at available and adds the income that has not landed', () => {
  const f = forecast(base());
  expect(f.start).toEqual({ carryOverOut: 100000, negativeBalances: 0, stillNeeded: 0, available: 100000 });
  expect(f.base.months).toHaveLength(13);
  const [m0, m1] = f.base.months;
  expect(m0).toMatchObject({ month: MONTH, planned: 0, setAsides: 0, earmarks: 0, extra: 0, end: 1600000, short: false });
  expect(m0!.income).toEqual({ sources: [{ source: 'Salary', amount: 1500000, fixedTransfer: false }], total: 1500000, fixedTransfer: 0 });
  expect(m1).toMatchObject({ month: '2026-12', planned: 280000, end: 2820000 });
  expect(f.base.lowest).toEqual({ month: MONTH, end: 1600000 });
  expect(f.base.firstShortMonth).toBeNull();
  expect(f.floor).toBeNull();
  expect(f.lowUnavailable).toBe('not_enough_history');
});

test('income that already landed this month is not counted again', () => {
  const f = forecast(base({ currentRows: [row({ date: '2026-11-10', amount: 1500000 })] }));
  expect(f.base.months[0]).toMatchObject({ end: 100000, income: { sources: [], total: 0 } });
});

test('an extra cost in a later month can make the run short', () => {
  const f = forecast(base(), { month: '2027-01', amount: 5000000 });
  expect(f.base.months[2]).toMatchObject({ month: '2027-01', extra: 5000000, end: -960000, short: true });
  expect(f.base.firstShortMonth).toBe('2027-01');
  expect(f.base.lowest).toEqual({ month: '2027-01', end: -960000 });
  // Without the extra, month 2 is 4040000.
  expect(forecast(base()).base.months[2]!.end).toBe(4040000);
});

test('an extra cost in the current month comes out of month 0', () => {
  const f = forecast(base(), { month: MONTH, amount: 700000 });
  expect(f.base.months[0]).toMatchObject({ extra: 700000, end: 900000 });
});

test('year earmarks come out of month 0', () => {
  const f = forecast(base({ yearEarmarks: 300000 }));
  expect(f.base.months[0]).toMatchObject({ earmarks: 300000, end: 1300000 });
  expect(f.base.months[1]!.earmarks).toBe(0);
});

test('set-asides are counted apart from planned lines', () => {
  const f = forecast(base({
    snap: { month: MONTH, toBudget: 100000, categories: [cat('rent', 'Needs / Rent', 280000, 0), cat('trip', 'Trip', 0, 0)] },
    totals: { ...totals, budgeted: 280000 },
  }, { categories: [rent, { categoryId: 'trip', kind: 'setaside', priority: 2, target: 6000, due: '2027-04' }] }));
  expect(f.base.months[1]).toMatchObject({ planned: 280000, setAsides: 100000 });
  expect(f.base.months[6]).toMatchObject({ month: '2027-05', setAsides: 0 });
});

test('a fixed transfer is left out of the run without it', () => {
  const f = forecast(base({}, { incomeSources: [salary,
    { name: 'Transfer', payee: 'Self', expectedAmount: 3000, expectedDay: 5, fixedTransfer: true }] }));
  const [m0, m1] = f.base.months;
  expect(m0!.income).toMatchObject({ total: 1800000, fixedTransfer: 300000 });
  expect(m0!.income.sources).toContainEqual({ source: 'Transfer', amount: 300000, fixedTransfer: true });
  expect(m1!.end - m1!.endWithoutTransfer).toBe(600000);
  expect(f.base.lowestWithoutTransfer).toEqual({ month: MONTH, end: 1600000 });
});

test('a fixed transfer that already landed in an income category is taken out of the run without it', () => {
  const sources = [salary, { name: 'Transfer', payee: 'Self', expectedAmount: 3000, expectedDay: 5, fixedTransfer: true }];
  const snap = { month: MONTH, toBudget: 100000, categories: [cat('rent', 'Needs / Rent', 280000, 0), cat('sal', 'Income', 0, 0, { isIncome: true })] };
  const landed = (category: string | null) => row({ id: 'tr', date: '2026-11-05', payee: 'Self', importedPayee: 'Self', amount: 300000, category });
  const f = forecast(base({ snap, currentRows: [landed('sal')] }, { incomeSources: sources }));
  const [m0, m1] = f.base.months;
  // The landed deposit is already in available; month 1 expects another transfer.
  expect(m0).toMatchObject({ end: 1600000, endWithoutTransfer: 1300000 });
  expect(m1!.end - m1!.endWithoutTransfer).toBe(600000);
  expect(f.base.lowestWithoutTransfer).toEqual({ month: MONTH, end: 1300000 });
  // A deposit with no category (or in a non-income category) is outside Actual's totals, so nothing is taken out for it.
  for (const category of [null, 'rent']) {
    const g = forecast(base({ snap, currentRows: [landed(category)] }, { incomeSources: sources }));
    expect(g.base.months[0]).toMatchObject({ end: 1600000, endWithoutTransfer: 1600000 });
  }
});

test('the low run takes the lower of the plan and the average, and leaves fixed transfers alone', () => {
  const f = forecast(base({ averages: new Map([['Salary', 1000000], ['Transfer', 1]]) }, { incomeSources: [salary,
    { name: 'Transfer', payee: 'Self', expectedAmount: 3000, expectedDay: 5, fixedTransfer: true }] }));
  expect(f.lowUnavailable).toBeNull();
  const salaryIn = (run: typeof f.base | null, i: number) => run!.months[i]!.income.sources.find(s => s.source === 'Salary')!.amount;
  expect(salaryIn(f.low, 1)).toBe(1000000);
  expect(salaryIn(f.base, 1)).toBe(1500000);
  expect(f.low!.months[1]!.income.sources.find(s => s.source === 'Transfer')!.amount).toBe(300000);
  // An average above the plan never lifts the low run.
  expect(salaryIn(forecast(base({ averages: new Map([['Salary', 2000000]]) })).low, 1)).toBe(1500000);
});

test('the low run keeps the expected amount of a source limited to some months or one that started inside the averaged window', () => {
  const bonus = { name: 'Bonus', payee: 'Employer', expectedAmount: 6000, expectedDay: 10, months: ['03'] };
  const newer = { name: 'Newer', payee: 'Client', expectedAmount: 3000, expectedDay: 10, from: '2026-10' };
  const f = forecast(base({ averages: new Map([['Salary', 1000000], ['Bonus', 0], ['Newer', 100000]]) }, { incomeSources: [salary, bonus, newer] }));
  const at = (run: typeof f.base | null, month: string, source: string) =>
    run!.months.find(m => m.month === month)!.income.sources.find(s => s.source === source)?.amount;
  expect(at(f.low, '2027-03', 'Bonus')).toBe(600000);
  expect(at(f.low, '2026-12', 'Newer')).toBe(300000);
  // An always-active source is still capped at its average.
  expect(at(f.low, '2026-12', 'Salary')).toBe(1000000);
  expect(at(f.base, '2026-12', 'Salary')).toBe(1500000);
});

test('with no averages there is no low run', () => {
  const f = forecast(base());
  expect(f.low).toBeNull();
  expect(f.lowUnavailable).toBe('not_enough_history');
});

test('a source with months counts only in those months', () => {
  const f = forecast(base({}, { incomeSources: [{ ...salary, months: ['03'] }] }));
  const march = f.base.months.filter(m => m.income.total > 0).map(m => m.month);
  expect(march).toEqual(['2027-03']);
});

test('the floor is returned in minor units', () => {
  expect(forecast(base({}, { floor: 2500.5 })).floor).toBe(250050);
});

test('the notes say what the forecast leaves out', () => {
  const f = forecast(base());
  expect(f.notes.map(n => [n.effect, n.text])).toEqual([
    ['always', 'Income after today is expected, not landed: it counts in the month the plan expects it.'],
    ['always', 'Every month is assumed to fund its plan in full.'],
    ['less', "Spending outside the plan's lines is not included."],
    ['longer', 'Money already in category balances is not counted.'],
    ['always', 'Savings outside Actual are not counted.'],
  ]);
  const empty = forecast(base({ snap: { month: MONTH, toBudget: 0, categories: [cat('rent', 'Needs / Rent', 0, 0)] }, totals: { ...totals, budgeted: 0, carryOverIn: 0 } }));
  expect(empty.notes.map(n => n.text)).not.toContain('Money already in category balances is not counted.');
});
