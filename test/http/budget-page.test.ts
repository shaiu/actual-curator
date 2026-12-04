import { expect, test } from 'vitest';
import { createBudgetPage, loadBudgetPage, renderBudget } from '../../src/http/budget-page.ts';
import { dailyPace } from '../../src/budget/pace.ts';
import { PLAN_SAVED, makeBudgetApp, plan, row, snapshot } from '../helpers/budget-http.ts';

const auth = { authorization: 'Bearer secret' };
const setup = (withPlan = true) => {
  const h = makeBudgetApp();
  if (withPlan) h.files.savePlan(plan as never, { by: 't', why: 't' }, PLAN_SAVED);
  h.store.rows = [row({ id: 'pay' })];
  const api = async (path: string) => h.app.request(path, { headers: auth });
  return { ...h, api, now: new Date('2026-11-20T09:00:00Z') };
};
const ok = async (t: string) => (t === 'good' ? 'me@example.com' : null);
const pageOf = (s: ReturnType<typeof setup>, verify?: typeof ok) => createBudgetPage({ api: s.api, verify, now: () => s.now });
const signed = { headers: { 'cf-access-jwt-assertion': 'good' } };

test('loads the same status and proposal the advisor reads', async () => {
  const s = setup();
  const v = await loadBudgetPage(s.api, { now: s.now });
  expect(v.error).toBeNull();
  expect(v.month).toBe('2026-11');
  const status = await (await s.api('/v1/budget/status?month=2026-11')).json();
  expect(v.status).toEqual(status);
  expect(v.proposal?.proposal.available).toEqual({ amount: 500000, formatted: '5000.00' });
  expect(v.proposal?.landed.map(l => l.source)).toEqual(['Salary']);
});

test('renders the hero, the lines with a pace mark, fixed bills, the proposal and income, in Hebrew by default', async () => {
  const s = setup();
  const html = renderBudget(await loadBudgetPage(s.api, { now: s.now }), 'he');
  expect(html).toContain('dir="rtl"');
  expect(html).toContain('נשאר להוצאות שוטפות');
  // groceries 1,000 + fun 500 + insurance 300 budgeted, 200 spent: 1,600 left.
  expect(html).toContain('₪1,600');
  expect(html).toContain('Groceries');
  expect(html).toMatch(/<em style="inset-inline-start:/);
  expect(html).toContain('חשבונות קבועים');
  expect(html).toContain('הצעת היועץ');
  expect(html).toContain('מוצע ₪2,800'); // rent's proposed amount
  expect(html).toContain('Salary');
});

test('a month before any plan says so instead of failing', async () => {
  const s = setup(false);
  const v = await loadBudgetPage(s.api, { now: s.now });
  expect(v.error).toBe('no_plan');
  expect(renderBudget(v, 'en')).toContain('No budget plan yet');
});

test('a past month shows status and no proposal', async () => {
  const s = setup();
  const v = await loadBudgetPage(s.api, { now: s.now, month: '2026-10' });
  expect(v.status?.month).toBe('2026-10');
  expect(v.proposal).toBeNull();
});

test('a past month with overspending shows the cover proposal', async () => {
  const s = setup();
  const oct = snapshot('2026-10');
  Object.assign(oct.categories.find(c => c.id === 'groc')!, { spent: -120000, balance: -20000 });
  s.store.snaps.set('2026-10', oct);
  const v = await loadBudgetPage(s.api, { now: s.now, month: '2026-10' });
  expect(v.proposal?.proposal.mode).toBe('cover');
  expect(renderBudget(v, 'he')).toContain('כיסוי החריגות של החודש');
});

test('the page writes nothing', async () => {
  const s = setup();
  await pageOf(s, ok).request('/budget', signed);
  expect(s.store.writes ?? []).toEqual([]);
});

test('GET /budget needs a Cloudflare Access sign-in, and does not exist without Access', async () => {
  const s = setup();
  expect((await pageOf(s, ok).request('/budget')).status).toBe(403);
  const r = await pageOf(s, ok).request('/budget?lang=en', signed);
  expect(r.status).toBe(200);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(r.headers.get('set-cookie')).toMatch(/budget_lang=en/);
  expect(await r.text()).toContain('dir="ltr"');
  expect((await pageOf(s).request('/budget', signed)).status).toBe(404);
});

const mny = (n: number) => ({ amount: n * 100, formatted: n.toFixed(2) });
const line = (label: string, budgeted: number, spent: number, balance: number, expected = 0) => ({ categoryId: label, label, kind: 'variable' as const,
  budgeted: mny(budgeted), spent: mny(spent), balance: mny(balance), expectedByToday: mny(expected), projected: mny(spent), status: 'ok' as const });
/** The status's `daily`, as the curator computes it from these lines (agorot in, Money out). */
const dailyOf = (lines: ReturnType<typeof line>[], current: boolean) => {
  const d = dailyPace(lines.map(l => ({ ...l, budgeted: l.budgeted.amount, spent: l.spent.amount, balance: l.balance.amount,
    expectedByToday: l.expectedByToday.amount, projected: l.projected.amount })), current);
  const m = (n: number) => ({ amount: n, formatted: (n / 100).toFixed(2) });
  return { ...d, held: m(d.held), budgeted: m(d.budgeted), carriedIn: m(d.carriedIn), spent: m(d.spent), left: m(d.left),
    expectedByToday: m(d.expectedByToday), gap: m(d.gap) };
};
const view = (lines: ReturnType<typeof line>[], proposing: boolean, available = 100) => ({ month: '2026-11', today: '2026-11-21', error: null,
  status: { month: '2026-11', today: '2026-11-21', totals: { budgeted: mny(0), spent: mny(0), balance: mny(0) }, lines, daily: dailyOf(lines, true),
    moves: [{ fromLabel: 'Needs / Gas ⛽', toLabel: 'Bills / Phone', amount: mny(80) }] },
  proposal: { proposal: { proposalId: 'abcdef123456', available: mny(available), proposed: mny(proposing ? 50 : 0), remaining: mny(50),
    lines: [{ label: 'Wants / Fun', priority: 3, planned: mny(50), budgeted: mny(0), propose: mny(proposing ? 50 : 0), unfunded: mny(0) }] },
    landed: [], expected: [] } });

test('a line is measured against what it held this month, carry-over included (Entertainment, 2026-11-21)', () => {
  const html = renderBudget(view([line('Wants / Entertainment', 0, 941, 133)], false), 'en');
  expect(html).toContain('₪941 of ₪1,074');
  expect(html).toContain('₪133 left');
  expect(html).toContain('of ₪1,074 the lines held this month');
});

test('an empty line is left out, and names are direction-isolated', () => {
  const html = renderBudget(view([line('Needs / Beauty care', 0, 0, 0), line('Needs / Gas ⛽', 1855, 384, 1471)], false), 'he');
  expect(html).not.toContain('Beauty care');
  expect(html).toContain('<bdi>Gas ⛽</bdi>');
});

test('suggested moves show only while no proposal gives money', () => {
  const lines = [line('Needs / Gas ⛽', 1855, 384, 1471)];
  expect(renderBudget(view(lines, false), 'he')).toContain('<bdi>Gas ⛽</bdi> ← <bdi>Phone</bdi>');
  expect(renderBudget(view(lines, true), 'he')).not.toContain('היועץ עשוי להציע העברה');
});

test('categories outside the plan get their own section; excluded ones are collapsed apart', () => {
  const v = view([line('Needs / Gas ⛽', 1855, 384, 1471)], false) as any;
  v.status.unplanned = [{ categoryId: 'auto', label: 'Needs / 🚗 Auto maintenance', spent: mny(2922), balance: mny(-2922) }];
  v.status.excluded = [{ categoryId: 'biz', label: "Needs / Inbal's Business Stuff", spent: mny(15766), balance: mny(-15766) }];
  const html = renderBudget(v, 'en');
  expect(html).toContain('Not in the plan');
  expect(html).toContain("Paid in November without a budget. Until it is covered, November&#39;s free money looks bigger");
  expect(html).toContain('<bdi>🚗 Auto maintenance</bdi>');
  expect(html).toContain('₪2,922 over');
  expect(html).toMatch(/<details><summary>Left out by decision \(1\)<\/summary>/);
  delete v.status.unplanned; delete v.status.excluded;
  expect(renderBudget(v, 'en')).not.toContain('Not in the plan');
});

test('the not-in-the-plan hint shows only while a line is overspent, and a past month asks for a cover', () => {
  const v = view([line('Needs / Gas ⛽', 1855, 384, 1471)], false) as any;
  v.status.unplanned = [{ categoryId: 'yt', label: 'Fun / Youtube', spent: mny(30), balance: mny(0) }];
  expect(renderBudget(v, 'en')).toContain('Not in the plan');
  expect(renderBudget(v, 'en')).not.toContain('without a budget');
  v.status.unplanned[0].balance = mny(-30);
  v.today = '2026-12-01';
  const past = renderBudget(v, 'en');
  expect(past).toContain('ask the advisor to cover November&#39;s overspending');
  expect(past).not.toContain('add these categories to the plan');
  expect(renderBudget(v, 'he')).toContain('בקשו מהיועץ לכסות את החריגות של');
});

test('every planned, unplanned and excluded line links to its category page', async () => {
  const s = setup();
  const html = renderBudget(await loadBudgetPage(s.api, { now: s.now }), 'en');
  expect(html).toContain('href="/budget/category?month=2026-11&amp;id=groc"');
  expect(html).toContain('href="/budget/category?month=2026-11&amp;id=rent"');
  const v = view([line('Needs / Gas ⛽', 1855, 384, 1471)], true) as any;
  v.status.unplanned = [{ categoryId: 'auto', label: 'Needs / Auto', spent: mny(2922), balance: mny(-2922) }];
  v.status.excluded = [{ categoryId: 'biz', label: 'Needs / Biz', spent: mny(100), balance: mny(-100) }];
  const h = renderBudget(v, 'en');
  for (const id of ['Needs%20%2F%20Gas%20%E2%9B%BD', 'auto', 'biz']) expect(h).toContain(`href="/budget/category?month=2026-11&amp;id=${id}"`);
  // Proposal lines and moves carry labels only: no link.
  expect(h).not.toMatch(/<a class="cat"[^>]*>(<bdi>)?Fun/);
});

// 2026-12-04, day 4 of 31: ₪17,420 left of ₪21,516 held (₪13,904 budgeted + ₪7,612 carried in), ₪4,096 spent. An even
// pace on the month's budget expects ₪1,794, so the page said "₪2,302 ahead of today's pace" and it was read as slack.
const dec4 = () => {
  const v = view([line('Needs / Groceries', 13904, 4096, 17420, 1794)], false, -330) as any;
  v.month = '2026-12'; v.today = '2026-12-04'; v.status.month = '2026-12'; v.status.today = '2026-12-04';
  return v;
};

test('the pace line names its basis and says when carried balances still cover it (2026-12-04)', () => {
  const en = renderBudget(dec4(), 'en');
  expect(en).toContain('Spent ₪2,302 more than expected by today');
  expect(en).toContain('Spent so far ₪4,096. Expected by today from this month&#39;s budget (₪13,904, not counting carried balances): ₪1,794.');
  expect(en).toContain('of ₪21,516 the lines held this month (₪13,904 budgeted this month + ₪7,612 carried from earlier months)');
  expect(en).toContain('Balances carried from earlier months still cover the difference.');
  expect(en).toContain('<p class="pace mute">'); // covered: not amber
  expect(en).not.toContain('ahead of');
  const he = renderBudget(dec4(), 'he');
  expect(he).toContain('הוצאתם ₪2,302 יותר מהצפוי עד היום');
  expect(he).toContain('בלי יתרות מחודשים קודמים');
  expect(he).toContain('היתרות מחודשים קודמים עדיין מכסות את ההפרש.');
});

test('faster than expected beyond the carried balances is amber; slower is green', () => {
  const fast = dec4(); fast.status.lines = [line('Needs / Groceries', 13904, 4096, 9810, 1794)]; fast.status.daily = dailyOf(fast.status.lines, true);
  expect(fast.status.daily.carryCoversGap).toBe(false);
  const en = renderBudget(fast, 'en');
  expect(en).toContain('<p class="pace warn">Spent ₪2,302 more than expected by today');
  expect(en).not.toContain('still cover the difference');
  const slow = dec4(); slow.status.lines = [line('Needs / Groceries', 13904, 1000, 12904, 1794)]; slow.status.daily = dailyOf(slow.status.lines, true);
  expect(renderBudget(slow, 'en')).toContain('<p class="pace good">Spent ₪794 less than expected by today');
  expect(renderBudget(slow, 'he')).toContain('הוצאתם ₪794 פחות מהצפוי עד היום');
});

test('the pace line says which way spending runs, and a negative free amount gets its own hint (2026-12-04)', () => {
  // Spent 384 against 0 expected by today: spending faster than expected.
  const fast = view([line('Needs / Gas ⛽', 1855, 384, 1471)], false) as any;
  const en = renderBudget(fast, 'en');
  expect(en).toContain('Spent ₪384 more than expected by today');
  expect(en).not.toContain('ahead of');
  expect(renderBudget(fast, 'he')).toContain('הוצאתם ₪384 יותר מהצפוי עד היום');
  fast.status.lines[0].expectedByToday = mny(1000); fast.status.daily = dailyOf(fast.status.lines, true);
  expect(renderBudget(fast, 'en')).toContain('Spent ₪616 less than expected by today');

  fast.status.lines[0].expectedByToday = mny(0); fast.status.daily = dailyOf(fast.status.lines, true);
  expect(en).toContain('It carries into next month as a cushion.');
  fast.proposal.proposal.available = mny(-330);
  const neg = renderBudget(fast, 'en');
  expect(neg).toContain('-₪330');
  expect(neg).toContain('The lines were given more than came in.');
  expect(neg).not.toContain('cushion');
  expect(renderBudget(fast, 'he')).toContain('לקווים חולק יותר ממה שנכנס.');
});
