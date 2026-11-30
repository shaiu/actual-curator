import { describe, expect, test } from 'vitest';
import { planInputSchema, planSchema } from '../../src/budget/types.ts';

const base = { version: 1, incomeSources: [] };
const cat = (c: object) => ({ ...base, categories: [{ categoryId: 'x', priority: 1, ...c }] });

test('plan — fills default thresholds', () => {
  const p = planSchema.parse({ version: 1, categories: [], incomeSources: [] });
  expect(p.thresholds).toEqual({ watchPct: 15, watchMin: 150, offPct: 10, projectFromDay: 7 });
});

test('plan — setaside needs target and due', () => {
  expect(() => planSchema.parse(cat({ kind: 'setaside' }))).toThrow();
  expect(() => planSchema.parse(cat({ kind: 'setaside', target: 1000, due: '2027-03' }))).not.toThrow();
});

test('plan — fixed/variable need amount', () => {
  expect(() => planSchema.parse(cat({ kind: 'fixed' }))).toThrow();
  expect(() => planSchema.parse(cat({ kind: 'variable' }))).toThrow();
  expect(() => planSchema.parse(cat({ kind: 'variable', amount: 500 }))).not.toThrow();
});

test('plan — excluded rejects amount', () => {
  expect(() => planSchema.parse(cat({ kind: 'excluded', amount: 5 }))).toThrow();
  expect(() => planSchema.parse(cat({ kind: 'excluded' }))).not.toThrow();
});

test('plan — due must be YYYY-MM', () => {
  expect(() => planSchema.parse(cat({ kind: 'setaside', target: 1, due: '2027-3' }))).toThrow();
  expect(() => planSchema.parse(cat({ kind: 'setaside', target: 1, due: '2027-13' }))).toThrow();
});

test('plan — duplicate categoryId rejected', () => {
  const dup = { ...base, categories: [
    { categoryId: 'x', priority: 1, kind: 'fixed', amount: 1 },
    { categoryId: 'x', priority: 2, kind: 'fixed', amount: 2 },
  ] };
  expect(() => planSchema.parse(dup)).toThrow();
});

describe('plan v2', () => {
  const line = { categoryId: 'x', priority: 1, kind: 'variable', amount: 500 };
  const src = { name: 'Salary', payee: 'Acme', expectedAmount: 100, expectedDay: 5 };
  const withSource = (s: object) => ({ version: 2, categories: [], incomeSources: [{ ...src, ...s }] });
  const withLine = (c: object) => ({ version: 2, incomeSources: [], categories: [{ ...line, ...c }] });

  test('a v1 plan parses to version 2 with every line and source unchanged', () => {
    const v1 = {
      version: 1,
      categories: [
        { categoryId: 'a', kind: 'fixed', priority: 1, amount: 100, protected: true, note: 'n' },
        { categoryId: 'b', kind: 'setaside', priority: 2, target: 900, due: '2027-03' },
        { categoryId: 'c', kind: 'excluded', priority: 3 },
      ],
      incomeSources: [{ ...src, fixedTransfer: true, account: 'acc' }],
    };
    const p = planSchema.parse(v1);
    expect(p.version).toBe(2);
    expect(p.categories).toEqual(v1.categories);
    expect(p.incomeSources).toEqual(v1.incomeSources);
    expect(p.thresholds).toEqual({ watchPct: 15, watchMin: 150, offPct: 10, projectFromDay: 7 });
  });

  test('byMonth, from, until on a fixed or variable line; months, from, until on a source; floor', () => {
    const p = planSchema.parse({
      ...withLine({ byMonth: { '07': 3000 }, from: '2026-12', until: '2027-12' }),
      incomeSources: [{ ...src, months: ['03', '09'], from: '2027-01', until: '2027-12' }], floor: 1000.5,
    });
    expect(p.categories[0]).toMatchObject({ byMonth: { '07': 3000 }, from: '2026-12', until: '2027-12' });
    expect(p.incomeSources[0]).toMatchObject({ months: ['03', '09'], from: '2027-01', until: '2027-12' });
    expect(p.floor).toBe(1000.5);
  });

  test.each([
    ['byMonth on a set-aside', withLine({ kind: 'setaside', amount: undefined, target: 1, due: '2027-03', byMonth: { '07': 1 } })],
    ['from on an excluded line', withLine({ kind: 'excluded', amount: undefined, from: '2027-01' })],
    ['a line from after its until', withLine({ from: '2027-02', until: '2027-01' })],
    ['a source from after its until', withSource({ from: '2027-02', until: '2027-01' })],
    ['empty months', withSource({ months: [] })],
    ['month 13', withSource({ months: ['13'] })],
    ['duplicate months', withSource({ months: ['03', '03'] })],
    ['byMonth key 13', withLine({ byMonth: { '13': 1 } })],
    ['a negative byMonth amount', withLine({ byMonth: { '07': -1 } })],
    ['a negative floor', { version: 2, categories: [], incomeSources: [], floor: -1 }],
    ['a floor with 3 decimals', { version: 2, categories: [], incomeSources: [], floor: 1.234 }],
  ])('refuses %s', (_name, plan) => {
    expect(() => planSchema.parse(plan)).toThrow();
  });

  test('planInputSchema refuses a misspelled key and names it; the same plan without it is accepted', () => {
    const ok = withLine({});
    expect(() => planInputSchema.parse(ok)).not.toThrow();
    const typo = planInputSchema.safeParse(withLine({ bymonth: {} }));
    expect(typo.success).toBe(false);
    expect(JSON.stringify(typo.error?.issues)).toContain('bymonth');
    expect(planInputSchema.safeParse(withSource({ untill: '2027-01' })).success).toBe(false);
    expect(planInputSchema.safeParse({ ...ok, flor: 1 }).success).toBe(false);
  });

  test('the lenient planSchema still strips an unknown key', () => {
    expect(planSchema.parse(withLine({ bymonth: {} })).categories[0]).not.toHaveProperty('bymonth');
  });
});
