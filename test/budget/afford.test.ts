import { describe, expect, test } from 'vitest';
import { afford, newEarmarkId, openEarmarks, withEarmarks, type AffordInput } from '../../src/budget/afford.ts';
import { availableNow } from '../../src/budget/runway.ts';
import { type CategoryMonth, type Earmark, type MonthSnapshot, type MonthTotals, type PlanInput, planSchema } from '../../src/budget/types.ts';
import { cat } from '../helpers/budget-http.ts';

const NOW = '2026-11-15';
const MONTH = '2026-11';
const parse = (over: Partial<PlanInput> = {}) => planSchema.parse({ version: 2, categories: LINES, incomeSources: SOURCES, ...over });
const LINES: PlanInput['categories'] = [
  { categoryId: 'rent', kind: 'fixed', priority: 1, amount: 2800 },
  { categoryId: 'groc', kind: 'variable', priority: 2, amount: 1000 },
  { categoryId: 'fun', kind: 'variable', priority: 3, amount: 500 },
  { categoryId: 'prot', kind: 'variable', priority: 2, amount: 300, protected: true },
  { categoryId: 'biz', kind: 'excluded', priority: 9 },
];
const SOURCES: PlanInput['incomeSources'] = [{ name: 'Salary', payee: 'Employer', expectedAmount: 15000, expectedDay: 10 }];
const baseTotals: MonthTotals = { carryOverIn: 380000, income: 0, lastMonthOverspent: 0, budgeted: 280000, spent: 0, toBudget: 100000 };
/** Totals that make `available` exactly 100000 for this snapshot, so month 0 ends at 1600000 with the salary. */
const funded = (plan: AffordInput['plan'], snap: MonthSnapshot): MonthTotals =>
  ({ ...baseTotals, carryOverIn: baseTotals.carryOverIn + 100000 - availableNow(plan, snap, baseTotals).available });
const snapOf = (over: Record<string, CategoryMonth> = {}): MonthSnapshot => ({ month: MONTH, toBudget: 100000, categories: [
  cat('rent', 'Needs / Rent', 280000, 0),
  over.groc ?? cat('groc', 'Needs / Groceries', 100000, -20000),
  over.fun ?? cat('fun', 'Wants / Fun', 50000, 0),
  over.prot ?? cat('prot', 'Needs / Insurance', 30000, 0),
  cat('biz', 'Biz / Inbal', 0, 0),
  cat('sal', 'Income / Salary', 0, 0, { isIncome: true }),
] });
/** No slack on any line: every variable line is spent down to nothing. */
const tight = () => snapOf({ groc: cat('groc', 'Needs / Groceries', 0, 0), fun: cat('fun', 'Wants / Fun', 0, 0), prot: cat('prot', 'Needs / Insurance', 0, 0) });
const mark = (over: Partial<Earmark> = {}): Earmark => ({ earmarkId: 'em-0123456789', createdAt: '2026-11-10T09:00:00Z', amount: 40000,
  label: 'Bike', categoryId: 'groc', source: 'line', by: 'a', expires: '2026-12-31', ...over });
const input = (over: Partial<AffordInput> = {}): AffordInput => {
  const plan = over.plan ?? parse();
  const snap = over.snap ?? snapOf();
  return { plan, snap, totals: funded(plan, snap), today: NOW, currentRows: [], offbudget: new Set(), averages: null, earmarks: [],
    amount: 50000, month: MONTH, categoryId: 'groc', ...over };
};

describe('envelope', () => {
  test('a line that holds the money says yes at the first rung', () => {
    const a = afford(input());
    expect(a).toMatchObject({ verdict: 'yes', rung: 'envelope', status: 'covered', amount: 50000, month: MONTH, moves: [], year: null, uncovered: null,
      line: { categoryId: 'groc', label: 'Needs / Groceries', available: 80000, leftAfter: 30000 } });
  });

  test('an open line earmark lowers what the line holds', () => {
    const a = afford(input({ earmarks: [mark()] }));
    expect(a.rung).not.toBe('envelope');
    expect(a.line).toMatchObject({ available: 40000, leftAfter: 0 });
    expect(a.earmarks).toEqual([{ earmarkId: 'em-0123456789', label: 'Bike', amount: 40000, line: 'Needs / Groceries', source: 'line', expires: '2026-12-31' }]);
  });

  test('exactly what the line holds fits', () => {
    expect(afford(input({ amount: 80000 }))).toMatchObject({ rung: 'envelope', line: { leftAfter: 0 } });
  });
});

describe('move', () => {
  test('slack from an unprotected variable line covers the rest, and never from a protected one', () => {
    const a = afford(input({ amount: 100000, snap: snapOf({ prot: cat('prot', 'Needs / Insurance', 900000, 0) }) }));
    expect(a).toMatchObject({ verdict: 'yes', rung: 'move', status: 'covered', year: null, uncovered: null });
    expect(a.moves.length).toBeGreaterThan(0);
    expect(a.moves.every(m => m.from === 'fun' && m.to === 'groc')).toBe(true);
    expect(a.moves.reduce((s, m) => s + m.amount, 0)).toBeGreaterThanOrEqual(20000);
    // 80000 held + 20000 moved in - 100000 spent.
    expect(a.line).toMatchObject({ available: 80000, leftAfter: 0 });
  });

  test('leftAfter counts the whole 10-shekel moves, so it can be above 0', () => {
    // need 20050 is taken as 21000 (whole 10 shekels): 80000 + 21000 - 100050.
    const a = afford(input({ amount: 100050 }));
    expect(a.rung).toBe('move');
    expect(a.line).toMatchObject({ available: 80000, leftAfter: 950 });
  });

  test('an overspent line needs the cost plus what it is over, and nothing throws', () => {
    const snap = snapOf({ groc: cat('groc', 'Needs / Groceries', 0, -20000), fun: cat('fun', 'Wants / Fun', 100000, 0) });
    const a = afford(input({ snap, amount: 10000 }));
    expect(a).toMatchObject({ rung: 'move', line: { available: -20000, leftAfter: 0 } });
    expect(a.moves.reduce((s, m) => s + m.amount, 0)).toBe(30000);
  });

  test('moves that cannot cover the need fall through to the year', () => {
    const a = afford(input({ amount: 400000 }));
    expect(a.rung).not.toBe('move');
    expect(a.moves).toEqual([]);
  });

  test('a line earmark on a source line lowers the slack it can give', () => {
    const open = [mark({ categoryId: 'fun', amount: 50000, label: 'Gift' })];
    const a = afford(input({ amount: 100000, earmarks: open }));
    expect(a.rung).toBe('year');
  });
});

describe('year', () => {
  const yearInput = (over: Partial<AffordInput> = {}) => input({ snap: tight(), amount: 200000, plan: parse({ floor: 10000 }), ...over });

  test('with room above the floor the year says yes', () => {
    const a = afford(yearInput());
    expect(a).toMatchObject({ verdict: 'yes', rung: 'year', status: 'covered', moves: [], uncovered: null,
      year: { lowest: { month: MONTH, end: 1400000 }, lowestWithout: { month: MONTH, end: 1600000 }, alreadyBelowFloor: false,
        floor: 1000000, room: 400000, fromLine: 0, atLowIncome: null, withoutTransfer: true } });
    expect(a.year!.reliesOn).toEqual([{ source: 'Salary', amount: 1500000 }]);
    expect(a.line).toMatchObject({ available: 0, leftAfter: null });
  });

  test('no floor is unknown, not a guess', () => {
    const a = afford(yearInput({ plan: parse() }));
    expect(a).toMatchObject({ verdict: 'unknown', rung: 'year', status: 'no_floor', uncovered: null,
      year: { floor: null, room: null, atLowIncome: null, withoutTransfer: null, alreadyBelowFloor: false } });
  });

  test('below the floor is a no, with the amount that is not covered', () => {
    const a = afford(yearInput({ plan: parse({ floor: 20000 }) }));
    expect(a).toMatchObject({ verdict: 'no', rung: 'none', status: 'not_covered', uncovered: 200000, year: { room: -600000, alreadyBelowFloor: true } });
  });

  test('uncovered is only what the cost adds below the floor', () => {
    // The run without the cost ends at 1600000; a floor of 15000 shekels is 1500000, so only 100000 of the cost is over.
    const a = afford(yearInput({ plan: parse({ floor: 15000 }) }));
    expect(a).toMatchObject({ verdict: 'no', uncovered: 100000, year: { alreadyBelowFloor: false, room: -100000 } });
  });

  test('a cost in a later month skips the line rungs', () => {
    const a = afford(yearInput({ month: '2027-02', amount: 300000, snap: snapOf() }));
    expect(a).toMatchObject({ verdict: 'yes', rung: 'year', line: null, moves: [], year: { fromLine: 0 } });
    expect(a.notes).toContain('A cost in a later month is planned as a set-aside line, not earmarked.');
    expect(a.year!.lowest.month).not.toBe('2027-02');
  });

  test('a current-month cost with no line skips the line rungs', () => {
    const a = afford(input({ snap: snapOf(), categoryId: null, plan: parse({ floor: 10000 }), amount: 500000 }));
    expect(a).toMatchObject({ rung: 'year', line: null, moves: [] });
  });

  test('what the line holds is taken off the year cost', () => {
    const snap = snapOf({ groc: cat('groc', 'Needs / Groceries', 50000, 0), fun: cat('fun', 'Wants / Fun', 0, 0), prot: cat('prot', 'Needs / Insurance', 0, 0) });
    const a = afford(input({ snap, amount: 250000, plan: parse({ floor: 10000 }) }));
    expect(a.rung).toBe('year');
    expect(a.year).toMatchObject({ fromLine: 50000, lowest: { end: 1400000 } });
    // The year funds part of the cost, so the line's final state is not this rung's figure.
    expect(a.line).toMatchObject({ available: 50000, leftAfter: null });
  });

  test('year earmarks lower the year run and are reported', () => {
    const a = afford(yearInput({ earmarks: [mark({ source: 'year', categoryId: null, amount: 100000, label: 'Trip' })] }));
    expect(a.year).toMatchObject({ lowest: { end: 1300000 }, lowestWithout: { end: 1500000 } });
    expect(a.earmarks).toEqual([expect.objectContaining({ label: 'Trip', line: null, source: 'year' })]);
  });

  test('a lower-income run is reported when there is history', () => {
    const a = afford(yearInput({ averages: new Map([['Salary', 1000000]]) }));
    expect(a.year!.atLowIncome).toBe(false);
    expect(afford(yearInput({ averages: new Map([['Salary', 1500000]]) })).year!.atLowIncome).toBe(true);
  });

  test('the year rung carries the forecast notes, saying income is expected', () => {
    expect(afford(yearInput()).notes.join(' ')).toContain('expected, not landed');
  });
});

describe('earmarks', () => {
  test('an earmark is kept through its last day and dropped after it', () => {
    const list = [mark({ expires: '2026-11-15' })];
    expect(openEarmarks(list, '2026-11-15')).toHaveLength(1);
    expect(openEarmarks(list, '2026-11-16')).toHaveLength(0);
  });

  test('a closed earmark is not open', () => {
    expect(openEarmarks([mark({ closed: { at: '2026-11-12T00:00:00Z', by: 'a', reason: 'bought' } })], NOW)).toEqual([]);
  });

  test('withEarmarks lowers a line balance by each open line earmark and leaves year earmarks alone', () => {
    const s = withEarmarks(snapOf(), [mark(), mark({ earmarkId: 'em-aaaaaaaaaa', amount: 5000 }), mark({ earmarkId: 'em-bbbbbbbbbb', source: 'year', categoryId: null })]);
    expect(s.categories.find(c => c.id === 'groc')!.balance).toBe(35000);
    expect(snapOf().categories.find(c => c.id === 'groc')!.balance).toBe(80000);
  });

  test('ids are em- and ten hex digits, and differ', () => {
    const a = newEarmarkId();
    expect(a).toMatch(/^em-[0-9a-f]{10}$/);
    expect(newEarmarkId()).not.toBe(a);
  });
});
