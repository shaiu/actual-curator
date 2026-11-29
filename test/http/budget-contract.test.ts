// Committed response fixtures for every budget route. The ausie repo copies contract/budget/*.json and tests its MCP tools
// against them, so a change to a route's shape shows up here as a snapshot diff before it can break the other repo.
// Regenerate with `npx vitest run test/http/budget-contract.test.ts -u` and review the diff.
import { beforeEach, expect, test } from 'vitest';
import type { PlanInput } from '../../src/budget/types.ts';
import { PLAN_SAVED, cat, makeBudgetApp, plan, row, snapshot } from '../helpers/budget-http.ts';

// 2026-11-15 09:00 in Jerusalem (+02:00).
const NOW = new Date('2026-11-15T09:00:00+02:00');
// The status fixture runs a week later: a set-aside only reads `watch` from the 20th of its month.
const STATUS_NOW = new Date('2026-11-22T09:00:00+02:00');

let ctx: ReturnType<typeof makeBudgetApp>;
const auth = { authorization: 'Bearer secret' };
const json = (method: string, body: unknown) => ({ method, headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = (path: string) => ctx.app.request(`/v1/budget${path}`, { headers: auth });
const post = (path: string, body: unknown) => ctx.app.request(`/v1/budget${path}`, json('POST', body));
const savePlan = (p: PlanInput = plan) => ctx.files.savePlan(p as never, { by: 't', why: 't' }, PLAN_SAVED);

async function expectFixture(name: string, route: string, r: Response, status: number) {
  expect(r.status).toBe(status);
  const text = JSON.stringify({ route, status: r.status, body: await r.json() }, null, 2) + '\n';
  await expect(text).toMatchFileSnapshot(`../../contract/budget/${name}.json`);
}

/** An earmark id is random; a fixture must not change between runs, so it is swapped for a fixed one before it is pinned. */
const FIXED_ID = 'em-0123456789';
async function expectEarmarkFixture(name: string, route: string, r: Response, status: number) {
  expect(r.status).toBe(status);
  const body = await r.json() as { earmark: { earmarkId: string } };
  body.earmark.earmarkId = FIXED_ID;
  const text = JSON.stringify({ route, status: r.status, body }, null, 2) + '\n';
  await expect(text).toMatchFileSnapshot(`../../contract/budget/${name}.json`);
}

const proposalId = async () => ((await (await get('/propose')).json()) as { proposal: { proposalId: string } }).proposal.proposalId;

beforeEach(() => { ctx = makeBudgetApp({ now: NOW }); });

test('plan-null', async () => {
  await expectFixture('plan-null', 'GET /v1/budget/plan', await get('/plan'), 200);
});

test('propose', async () => {
  savePlan();
  ctx.store.rows = [row({})];
  await expectFixture('propose', 'GET /v1/budget/propose', await get('/propose'), 200);
});

test('apply', async () => {
  savePlan();
  const r = await post('/apply', { month: '2026-11', proposalId: await proposalId(), amounts: { groc: 50, misc: 100.5 }, approvedBy: 'shai' });
  await expectFixture('apply', 'POST /v1/budget/apply', r, 200);
});

test('move', async () => {
  savePlan();
  const r = await post('/move', { month: '2026-11', from: 'fun', to: 'groc', amount: 100, approvedBy: 'shai' });
  await expectFixture('move', 'POST /v1/budget/move', r, 200);
});

test('status: a setaside and a variable on watch, a variable off, a suggested move, one event of each kind', async () => {
  savePlan({
    ...plan,
    // With the default offPct (10) a variable line is `off` before it can be `watch`; a wider off band leaves room for both.
    thresholds: { watchPct: 15, watchMin: 150, offPct: 30, projectFromDay: 7 },
    categories: [
      ...plan.categories,
      { categoryId: 'trip', kind: 'setaside', priority: 4, target: 6000, due: '2027-05' },
      { categoryId: 'dine', kind: 'variable', priority: 3, amount: 1000 },
    ],
    incomeSources: [
      { name: 'Salary', payee: 'Employer', expectedAmount: 15000, expectedDay: 10 },
      { name: 'Alimony', payee: 'Inbal', expectedAmount: 5000, expectedDay: 5, fixedTransfer: true },
    ],
  });
  const s = snapshot('2026-11');
  s.categories.push(cat('trip', 'Wants / Trip', 20000, 0), cat('dine', 'Wants / Dining', 100000, -90000));
  s.categories.find(c => c.id === 'groc')!.spent = -105000; // groceries overspent: off
  s.categories.find(c => c.id === 'groc')!.balance = -5000;
  Object.assign(s.categories.find(c => c.id === 'misc')!, { spent: -3000, balance: -3000 }); // spent outside the plan: unplanned
  Object.assign(s.categories.find(c => c.id === 'biz')!, { spent: -7000, balance: -7000 }); // excluded by decision
  s.toBudget = 0; // no free money: a move is the only way to cover the overspend
  ctx.store.snaps.set('2026-11', s);
  ctx.store.rows = [row({}), row({ id: 'rv', date: '2026-11-15', amount: -500, notes: '#review' })];
  ctx.setNow(STATUS_NOW);
  const r = await get('/status');
  const body = await r.clone().json() as { lines: { categoryId: string; status: string }[]; moves: unknown[]; events: { kind: string }[] };
  expect(body.lines.find(l => l.categoryId === 'trip')!.status).toBe('watch');
  expect(body.lines.find(l => l.categoryId === 'dine')!.status).toBe('watch');
  expect(body.lines.find(l => l.categoryId === 'groc')!.status).toBe('off');
  expect(body.moves.length).toBeGreaterThan(0);
  expect([...new Set(body.events.map(e => e.kind))].sort()).toEqual(['income', 'pace', 'review', 'transfer_missing', 'unplanned']);
  await expectFixture('status', 'GET /v1/budget/status', r, 200);
});

/** Three months of salary, then this month: nothing landed yet, one uncategorized outflow. */
const gapRows = () => [
  ...['2026-08', '2026-09', '2026-10'].map(m => row({ id: `sal-${m}`, date: `${m}-10`, amount: 400000, category: 'sal' })),
  row({ id: 'gift', date: '2026-10-12', amount: 25000, payee: 'Gift', importedPayee: 'Gift', category: 'sal' }),
  row({ id: 'loose', date: '2026-11-03', amount: -4200, payee: 'Shop', importedPayee: 'Shop' }),
];
/** An excluded line with a negative budgeted amount, as a business category can have: it must only show combined. */
const gapMonth = (month: string, groc: number, biz: number) => {
  const s = snapshot(month);
  Object.assign(s.categories.find(c => c.id === 'groc')!, { budgeted: groc });
  Object.assign(s.categories.find(c => c.id === 'biz')!, { budgeted: biz });
  ctx.store.snaps.set(month, s);
  ctx.store.totals.set(month, { carryOverIn: 1180000, income: month === '2026-11' ? 0 : 400000, lastMonthOverspent: -5000,
    budgeted: groc + 80000 + biz, spent: 20000, toBudget: 1175000 - groc - 80000 - biz - 10000 });
};

test('summary', async () => {
  savePlan();
  gapMonth('2026-11', 100000, -4000);
  ctx.store.rows = gapRows();
  await expectFixture('summary', 'GET /v1/budget/summary', await get('/summary?month=2026-11'), 200);
});

test('history: one month missing, a move leaving the lines, an unconfirmed apply', async () => {
  savePlan();
  ctx.store.firstMonth = '2026-07';
  for (const m of ['2026-07', '2026-08', '2026-09', '2026-10']) gapMonth(m, 90000, -4000);
  gapMonth('2026-11', 100000, 0);
  ctx.store.rows = gapRows();
  const entry = { month: '2026-11', approvedBy: 'shai' };
  ctx.files.journal({ ...entry, op: 'move', from: 'groc', to: 'misc', amount: 2000 }, new Date('2026-11-04T08:00:00Z'));
  ctx.files.journal({ ...entry, op: 'apply', added: { groc: 12000 }, outcome: 'unconfirmed' }, new Date('2026-11-02T08:00:00Z'));
  await expectFixture('history', 'GET /v1/budget/history', await get('/history?month=2026-11'), 200);
});

test('runway', async () => {
  savePlan();
  gapMonth('2026-11', 100000, -4000);
  ctx.store.rows = gapRows();
  await expectFixture('runway', 'GET /v1/budget/runway', await get('/runway'), 200);
});

test('accounts', async () => {
  ctx.store.balances = [
    { id: 'a', name: 'Bank', offbudget: false, closed: false, balance: 1180000 },
    { id: 'off', name: 'Savings', offbudget: true, closed: false, balance: 25000000 },
    { id: 'old', name: 'Old card', offbudget: false, closed: true, balance: 0 },
  ];
  ctx.store.rows = [row({ id: 't-out', transferId: 't-in', date: '2026-11-05', amount: -300000, accountName: 'Bank', payee: 'Savings' }),
    row({ id: 't-in', transferId: 't-out', date: '2026-11-05', amount: 300000, account: 'off', accountName: 'Savings', payee: 'Bank' })];
  await expectFixture('accounts', 'GET /v1/accounts', await ctx.app.request('/v1/accounts', { headers: auth }), 200);
});

test('ack', async () => {
  savePlan();
  ctx.store.rows = [row({})];
  await expectFixture('ack', 'POST /v1/budget/status/ack', await post('/status/ack', { ids: ['income:t'] }), 200);
});

test('error-no_plan', async () => {
  await expectFixture('error-no_plan', 'GET /v1/budget/propose', await get('/propose'), 409);
});

test('error-stale_proposal', async () => {
  savePlan();
  const id = await proposalId();
  ctx.store.snaps.get('2026-11')!.toBudget += 100; // a deposit landed after propose
  const r = await post('/apply', { month: '2026-11', proposalId: id, amounts: { rent: 100 }, approvedBy: 'shai' });
  await expectFixture('error-stale_proposal', 'POST /v1/budget/apply', r, 409);
});

test('error-protected_source', async () => {
  savePlan();
  const r = await post('/move', { month: '2026-11', from: 'prot', to: 'groc', amount: 1, approvedBy: 'shai' });
  await expectFixture('error-protected_source', 'POST /v1/budget/move', r, 400);
});

test('error-over_available', async () => {
  savePlan();
  const r = await post('/apply', { month: '2026-11', proposalId: await proposalId(), amounts: { rent: 3000, groc: 2001 }, approvedBy: 'shai' });
  await expectFixture('error-over_available', 'POST /v1/budget/apply', r, 400);
});

// ---- plan v2, year, forecast, afford, earmarks ----

/** Rent and groceries are the lines; groceries hold 800 of their 1000 in the default snapshot, and fun has 500 to spare. */
const planV2 = (over: object = {}) => ({ ...plan, version: 2, ...over }) as PlanInput;
/** Nothing is free to budget and the rent is still to fund, so a cost has to come from the year rung. */
const tightYear = () => ctx.store.totals.set('2026-11', { carryOverIn: 560000, income: 0, lastMonthOverspent: 0, budgeted: 280000, spent: 0, toBudget: 0 });
/** Three months of salary at the planned amount, so the forecast's low run is a real one and not an empty-history average. */
const salaryHistory = () => { ctx.store.rows = ['2026-08', '2026-09', '2026-10'].map(m => row({ id: `p${m}`, date: `${m}-10`, amount: 1500000, category: 'sal' })); };
const earmarkBody = (over: object = {}) => ({ amount: 900, label: 'Fridge', categoryId: 'groc', source: 'line', moves: [{ from: 'fun', to: 'groc', amount: 100 }], by: 'alex', ...over });

test('plan: a v2 plan with byMonth, until, a source with months and a floor', async () => {
  savePlan(planV2({
    floor: 5000,
    categories: plan.categories.map(c => (c.categoryId === 'groc' ? { ...c, byMonth: { '12': 1500 } } : c.categoryId === 'fun' ? { ...c, until: '2027-06' } : c)),
    incomeSources: [...plan.incomeSources, { name: 'Bonus', payee: 'Employer', expectedAmount: 8000, expectedDay: 20, months: ['03', '09'], from: '2026-12' }],
  }));
  const r = await get('/plan');
  const body = await r.clone().json() as { plan: { version: number; floor: number; categories: { byMonth?: unknown; until?: string }[]; incomeSources: { months?: string[] }[] } };
  expect(body.plan.version).toBe(2);
  expect(body.plan.floor).toBe(5000);
  expect(body.plan.categories.some(c => c.byMonth !== undefined)).toBe(true);
  expect(body.plan.categories.some(c => c.until !== undefined)).toBe(true);
  expect(body.plan.incomeSources.some(s => s.months !== undefined)).toBe(true);
  await expectFixture('plan', 'GET /v1/budget/plan', r, 200);
});

test('year: the month totals agree with the line rows, so everything outside the lines is not negative', async () => {
  savePlan();
  // Each month's snapshot spends 200 on the lines; October's also spends 500 on the excluded category, which only shows as `outside`.
  for (let m = 1; m <= 11; m++) {
    const month = `2026-${String(m).padStart(2, '0')}`;
    ctx.store.totals.set(month, { carryOverIn: 0, income: 0, lastMonthOverspent: 0, budgeted: 0, spent: month === '2026-10' ? 70000 : 20000, toBudget: 0 });
  }
  await expectFixture('year', 'GET /v1/budget/year', await get('/year'), 200);
});

test('forecast: three months of history, so the low run is there', async () => {
  savePlan();
  ctx.store.rows = ['2026-08', '2026-09', '2026-10'].map(m => row({ id: `p${m}`, date: `${m}-10`, amount: 1000000, category: 'sal' }));
  const r = await get('/forecast');
  const body = await r.clone().json() as { low: unknown; lowUnavailable: unknown };
  expect(body.low).not.toBeNull();
  expect(body.lowUnavailable).toBeNull();
  await expectFixture('forecast', 'GET /v1/budget/forecast', r, 200);
});

test('afford-envelope: the line holds the cost', async () => {
  savePlan();
  const r = await get('/afford?amount=500&categoryId=groc');
  expect(await r.clone().json()).toMatchObject({ verdict: 'yes', rung: 'envelope', moves: [] });
  await expectFixture('afford-envelope', 'GET /v1/budget/afford', r, 200);
});

test('afford-move: other lines cover the rest', async () => {
  savePlan();
  const r = await get('/afford?amount=900&categoryId=groc');
  const body = await r.clone().json() as { rung: string; moves: unknown[] };
  expect(body.rung).toBe('move');
  expect(body.moves.length).toBeGreaterThan(0);
  await expectFixture('afford-move', 'GET /v1/budget/afford', r, 200);
});

test('afford-year: the year covers what the line does not, so the line has no leftAfter', async () => {
  savePlan(planV2({ floor: 5000 }));
  tightYear();
  salaryHistory();
  const r = await get('/afford?amount=9000&categoryId=groc');
  const body = await r.clone().json() as { verdict: string; rung: string; line: { leftAfter: unknown }; year: { fromLine: unknown } };
  expect(body).toMatchObject({ verdict: 'yes', rung: 'year', line: { leftAfter: null } });
  expect(body.year.fromLine).not.toBeNull();
  await expectFixture('afford-year', 'GET /v1/budget/afford', r, 200);
});

test('afford-no_floor: the year rung without a floor is unknown', async () => {
  savePlan();
  tightYear();
  const r = await get('/afford?amount=1000');
  expect(await r.clone().json()).toMatchObject({ verdict: 'unknown', rung: 'year', status: 'no_floor' });
  await expectFixture('afford-no_floor', 'GET /v1/budget/afford', r, 200);
});

test('afford-not_covered: nothing covers the cost', async () => {
  savePlan(planV2({ floor: 5000 }));
  tightYear();
  salaryHistory();
  const r = await get('/afford?amount=90000');
  const body = await r.clone().json() as { uncovered: unknown };
  expect(body).toMatchObject({ verdict: 'no', rung: 'none', status: 'not_covered' });
  expect(body.uncovered).not.toBeNull();
  await expectFixture('afford-not_covered', 'GET /v1/budget/afford', r, 200);
});

test('earmark: a move earmark', async () => {
  savePlan();
  const r = await post('/earmarks', earmarkBody());
  const body = await r.clone().json() as { moves: unknown[] };
  expect(body.moves).toHaveLength(1);
  await expectEarmarkFixture('earmark', 'POST /v1/budget/earmarks', r, 200);
});

test('earmark-close: a closed earmark', async () => {
  savePlan();
  const made = await (await post('/earmarks', earmarkBody({ amount: 300, moves: [] }))).json() as { earmark: { earmarkId: string } };
  const r = await post(`/earmarks/${made.earmark.earmarkId}/close`, { by: 'sam', reason: 'bought' });
  expect(await r.clone().json()).toMatchObject({ earmark: { closed: { by: 'sam', reason: 'bought' } } });
  await expectEarmarkFixture('earmark-close', 'POST /v1/budget/earmarks/{id}/close', r, 200);
});

test('error-no_longer_fits: the second of two confirms that do not both fit', async () => {
  savePlan();
  expect((await post('/earmarks', earmarkBody({ amount: 600, moves: [] }))).status).toBe(200);
  const r = await post('/earmarks', earmarkBody({ amount: 600, label: 'Desk', moves: [] }));
  await expectFixture('error-no_longer_fits', 'POST /v1/budget/earmarks', r, 409);
});

test('error-bad_category: a category that is not a line of the budget', async () => {
  savePlan();
  await expectFixture('error-bad_category', 'GET /v1/budget/afford', await get('/afford?amount=10&categoryId=nope'), 400);
});
