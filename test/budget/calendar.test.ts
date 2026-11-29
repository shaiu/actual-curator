import { describe, expect, it } from 'vitest';
import { expectedIn, lineActive, sourceActive } from '../../src/budget/calendar.ts';
import { planSchema } from '../../src/budget/types.ts';

const plan = planSchema.parse({
  version: 2,
  categories: [{ categoryId: 'a', kind: 'fixed', priority: 1, amount: 1, from: '2027-01', until: '2027-03' }],
  incomeSources: [
    { name: 'Every', payee: 'p', expectedAmount: 10.5, expectedDay: 1 },
    { name: 'Some', payee: 'p', expectedAmount: 20, expectedDay: 1, months: ['03', '09'], from: '2027-01', until: '2027-12' },
  ],
});

describe('calendar', () => {
  it('lineActive is inclusive at both ends', () => {
    const c = plan.categories[0]!;
    expect(['2026-12', '2027-01', '2027-03', '2027-04'].map(m => lineActive(c, m))).toEqual([false, true, true, false]);
  });

  it('sourceActive needs the month in range and in months', () => {
    const [every, some] = plan.incomeSources as [typeof plan.incomeSources[number], typeof plan.incomeSources[number]];
    expect(sourceActive(every, '2030-05')).toBe(true);
    expect(['2026-09', '2027-03', '2027-04', '2027-09', '2028-03'].map(m => sourceActive(some, m))).toEqual([false, true, false, true, false]);
  });

  it('expectedIn is agorot, 0 when inactive', () => {
    const [every, some] = plan.incomeSources as [typeof plan.incomeSources[number], typeof plan.incomeSources[number]];
    expect(expectedIn(every, '2027-05')).toBe(1050);
    expect(expectedIn(some, '2027-05')).toBe(0);
    expect(expectedIn(some, '2027-09')).toBe(2000);
  });
});
