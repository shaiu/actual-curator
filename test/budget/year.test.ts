import { describe, expect, test } from 'vitest';
import { yearView, type YearInput } from '../../src/budget/year.ts';
import { sourceTotals } from '../../src/budget/runway.ts';
import { type MonthSnapshot, type MonthTotals, type PlanInput, planSchema } from '../../src/budget/types.ts';
import { cat, row } from '../helpers/budget-http.ts';

const CURRENT = '2026-11';
const YEAR = '2026';
const parse = (p: Partial<PlanInput> = {}) => planSchema.parse({ version: 2, categories: LINES, incomeSources: SOURCES, ...p });
const LINES: PlanInput['categories'] = [
  { categoryId: 'rent', kind: 'fixed', priority: 1, amount: 2800 },
  { categoryId: 'groc', kind: 'variable', priority: 2, amount: 1000 },
  { categoryId: 'hid', kind: 'excluded', priority: 9 },
];
const SOURCES: PlanInput['incomeSources'] = [
  { name: 'Salary', payee: 'Employer', expectedAmount: 15000, expectedDay: 10 },
  { name: 'Transfer', payee: 'Relative', expectedAmount: 1000, expectedDay: 5, fixedTransfer: true },
];
const months = (year: string, upTo: number) => Array.from({ length: upTo }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
const snapOf = (month: string, hiddenSpent = 0): MonthSnapshot => ({ month, toBudget: 0, categories: [
  cat('rent', 'Needs / Rent', 280000, -280000), cat('groc', 'Needs / Groceries', 100000, -90000), cat('hid', 'Excluded / Thing', 0, -hiddenSpent),
  cat('sal', 'Income / Salary', 0, 0, { isIncome: true }) ] });
/** Actual's own totals: the lines' 370000 plus whatever the excluded category spent. */
const totalsOf = (hiddenSpent = 0): MonthTotals => ({ carryOverIn: 0, income: 0, lastMonthOverspent: 0, budgeted: 380000, spent: 370000 + hiddenSpent, toBudget: 0 });
const salary = (month: string) => row({ id: `s${month}`, date: `${month}-10`, amount: 1500000 });
const transfer = (month: string) => row({ id: `t${month}`, date: `${month}-05`, amount: 100000, payee: 'Relative', importedPayee: 'Relative' });

const input = (over: Partial<YearInput> = {}): YearInput => {
  const data = new Map(months(YEAR, 11).map(m => [m, { snap: snapOf(m, m === '2026-03' ? 5000 : 0), totals: totalsOf(m === '2026-03' ? 5000 : 0),
    rows: [salary(m), transfer(m)] }]));
  return { plan: parse(), year: YEAR, current: CURRENT, data,
    schedule: new Map([['rent', new Map([['2026-12', 280000]])], ['groc', new Map([['2026-12', 100000]])]]),
    labels: new Map([['rent', 'Needs / Rent'], ['groc', 'Needs / Groceries']]), offbudget: new Set(['off']), earmarks: [], ...over };
};

describe('lines', () => {
  test('to-date figures sum only the data months; planned is the twelve months, December from the schedule', () => {
    const v = yearView(input());
    const rent = v.lines.find(l => l.categoryId === 'rent')!;
    expect(rent).toEqual({ categoryId: 'rent', label: 'Needs / Rent', kind: 'fixed', planned: 12 * 280000,
      budgetedToDate: 11 * 280000, spentToDate: 11 * 280000, left: 280000 });
    const groc = v.lines.find(l => l.categoryId === 'groc')!;
    expect(groc).toMatchObject({ planned: 12 * 100000, budgetedToDate: 11 * 100000, spentToDate: 11 * 90000, left: 12 * 100000 - 11 * 90000 });
    expect(v.partial).toBe(true);
    expect(v.missingMonths).toEqual([]);
  });

  test('an excluded category is not a line', () => {
    const v = yearView(input());
    expect(v.lines.map(l => l.categoryId)).toEqual(['rent', 'groc']);
    expect(JSON.stringify(v)).not.toContain('hid');
    expect(JSON.stringify(v)).not.toContain('Excluded / Thing');
  });

  test('a line that ends in June plans six months', () => {
    const plan = parse({ categories: [{ ...LINES[0]!, until: '2026-06' }, LINES[1]!, LINES[2]!] });
    const rent = yearView(input({ plan, schedule: new Map([['rent', new Map([['2026-12', 0]])]]) })).lines.find(l => l.categoryId === 'rent')!;
    expect(rent.planned).toBe(6 * 280000);
    // Spent to date still counts every data month.
    expect(rent.spentToDate).toBe(11 * 280000);
    expect(rent.left).toBe(6 * 280000 - 11 * 280000);
  });

  test('lines plus outside add up to Actual spent over the data months', () => {
    const i = input();
    const v = yearView(i);
    expect(v.outside.spentToDate).toBe(5000);
    expect(v.totals.spentToDate + v.outside.spentToDate).toBe([...i.data.values()].reduce((s, d) => s + d.totals.spent, 0));
  });

  test('a past month with no data plans 0 and is listed as missing', () => {
    const data = input().data;
    data.delete('2026-02');
    const v = yearView(input({ data }));
    expect(v.missingMonths).toEqual(['2026-02']);
    expect(v.months[1]).toMatchObject({ month: '2026-02', planned: 0, budgeted: null, spent: null, incomeLanded: null });
    expect(v.lines.find(l => l.categoryId === 'rent')!.planned).toBe(11 * 280000);
  });

  test('a set-aside plans from each month own snapshot', () => {
    const plan = parse({ categories: [{ categoryId: 'trip', kind: 'setaside', priority: 1, target: 6000, due: '2026-12' }], incomeSources: [] });
    const data = new Map(months(YEAR, 11).map(m => [m, { snap: { month: m, toBudget: 0, categories: [cat('trip', 'Trip', 0, 0)] }, totals: totalsOf(), rows: [] }]));
    const v = yearView(input({ plan, data, labels: new Map([['trip', 'Trip']]), schedule: new Map([['trip', new Map([['2026-12', 1]])]]) }));
    // Each data month plans the share still needed from nothing saved: 6000 over the months to December.
    expect(v.months[10]!.planned).toBe(300000);
    expect(v.months[11]!.planned).toBe(1);
  });
});

describe('next year and past years', () => {
  test('next year plans every month from the schedule, with nothing budgeted or landed yet', () => {
    const every = (amount: number) => new Map<string, number>(months('2027', 12).map(m => [m, amount]));
    const schedule = new Map([['rent', every(280000)], ['groc', every(100000)]]);
    const v = yearView(input({ year: '2027', data: new Map(), schedule }));
    expect(v.partial).toBe(true);
    expect(v.missingMonths).toEqual([]);
    expect(v.lines.every(l => l.budgetedToDate === 0 && l.spentToDate === 0)).toBe(true);
    expect(v.lines[0]).toMatchObject({ planned: 12 * 280000, left: 12 * 280000 });
    expect(v.income.every(s => s.toDate === 0)).toBe(true);
    expect(v.income[0]!.planned).toBe(12 * 1500000);
    expect(v.months).toHaveLength(12);
    expect(v.months.every(m => m.budgeted === null && m.spent === null && m.incomeLanded === null && m.planned === 380000)).toBe(true);
    expect(v.outside.spentToDate).toBe(0);
  });

  test('a fully past year is not partial', () => {
    const data = new Map(months('2025', 12).map(m => [m, { snap: snapOf(m), totals: totalsOf(), rows: [] }]));
    const v = yearView(input({ year: '2025', current: CURRENT, data, schedule: new Map() }));
    expect(v.partial).toBe(false);
    expect(v.lines[0]!.planned).toBe(12 * 280000);
  });
});

describe('income', () => {
  test('every source is listed, a fixed transfer marked, planned against what landed', () => {
    const v = yearView(input());
    expect(v.income).toEqual([
      { source: 'Salary', fixedTransfer: false, planned: 12 * 1500000, toDate: 11 * 1500000 },
      { source: 'Transfer', fixedTransfer: true, planned: 12 * 100000, toDate: 11 * 100000 },
    ]);
    expect(v.totals).toMatchObject({ incomePlanned: 12 * 1600000, incomeToDate: 11 * 1600000 });
    expect(v.months[0]).toMatchObject({ incomePlanned: 1600000, incomeLanded: 1600000 });
    expect(v.months[11]).toMatchObject({ month: '2026-12', incomeLanded: null });
  });

  test('a source with months or an until month plans only those', () => {
    const plan = parse({ incomeSources: [{ name: 'Bonus', payee: 'Employer', expectedAmount: 5000, expectedDay: 1, months: ['03', '09'] },
      { name: 'Stipend', payee: 'School', expectedAmount: 1000, expectedDay: 1, until: '2026-04' }] });
    const v = yearView(input({ plan }));
    expect(v.income.map(s => s.planned)).toEqual([2 * 500000, 4 * 100000]);
  });

  test('deposits in an off-budget account do not count as landed', () => {
    const data = input().data;
    data.get('2026-01')!.rows.push(row({ id: 'off1', account: 'off', date: '2026-01-11', amount: 700000 }));
    expect(yearView(input({ data })).income[0]!.toDate).toBe(11 * 1500000);
  });

  test('a row counts toward the first source it matches', () => {
    const plan = parse({ incomeSources: [{ name: 'Any', payee: 'Em', expectedAmount: 1, expectedDay: 1 }, SOURCES[0]!] });
    const v = yearView(input({ plan }));
    expect(v.income.map(s => s.toDate)).toEqual([11 * 1500000, 0]);
  });

  test('the plan gap is planned lines less planned income', () => {
    const v = yearView(input());
    expect(v.totals.plannedGap).toBe(v.totals.planned - v.totals.incomePlanned);
    expect(v.totals.planned).toBe(12 * 380000);
    expect(v.totals.left).toBe(v.totals.planned - v.totals.spentToDate);
  });
});

test('notes carry the assumption every time, and earmarks pass through', () => {
  const earmarks = [{ earmarkId: 'em-0123456789', label: 'Trip', amount: 100000, line: null, source: 'year' as const, expires: '2027-03-31' }];
  const v = yearView(input({ earmarks }));
  expect(v.notes).toEqual(['Planned amounts after this month assume each month is funded at plan. Only applies and moves made through the curator change these figures; outside the plan\'s lines is one combined figure.']);
  expect(v.earmarks).toEqual(earmarks);
});

describe('sourceTotals', () => {
  const plan = parse();
  test('covers every source, the transfer included, and skips off-budget rows and transfers between accounts', () => {
    const rows = [salary('2026-01'), transfer('2026-01'), row({ id: 'x', account: 'off', amount: 5 }),
      row({ id: 'y', amount: 9, transferId: 'z' }), row({ id: 'w', amount: -100 })];
    expect(sourceTotals(plan, rows, new Set(['off']))).toEqual([
      { source: 'Salary', fixedTransfer: false, amount: 1500000 }, { source: 'Transfer', fixedTransfer: true, amount: 100000 }]);
  });
});
