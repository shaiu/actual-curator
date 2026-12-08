import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import type { CuratorRow, CuratorRule, NewCuratorRule, ReportRow } from '../../src/actual/types.ts';
import type { CategoryOption } from '../../src/classifier/types.ts';
import type { RunSummary } from '../../src/curator/run.ts';
import { BudgetFiles } from '../../src/budget/plan-store.ts';
import { type ApiStore, createApp } from '../../src/http/app.ts';
import { ReviewPayees } from '../../src/curator/review-payees.ts';
import { DecisionLog } from '../../src/log.ts';
import { parseVocabulary } from '../../src/vocabulary.ts';

const vocab = parseVocabulary(`
tags:
  - { tag: kids, meaning: for a child }
genericPayees: [PAYBOX]
memoKeyPatterns: ['לטובת:\\s*(.+?)(?:\\.|$)']
`);
const categories: CategoryOption[] = [{ id: 'coffee', label: 'Needs / Coffee', isIncome: false },
  { id: 'gifts', label: 'Wants / Gifts', isIncome: false }, { id: 'dining', label: 'Wants / Dining', isIncome: false },
  { id: 'groc', label: 'Needs / Groceries', isIncome: false }];
const row = (over: Partial<CuratorRow>): CuratorRow => ({ id: 't', date: '2026-10-10', account: 'a', accountName: 'Bank',
  amount: -2550, payee: 'ארומה', importedPayee: 'ארומה', notes: '', category: null, transferId: null, ...over });

class FakeStore implements ApiStore {
  rows: CuratorRow[] = [];
  ruleList: CuratorRule[] = [];
  spendRows: ReportRow[] = [];
  updates: { id: string; fields: object }[] = [];
  syncs = 0;
  async sync() { this.syncs++; }
  async categories(o?: { includeHidden?: boolean }) {
    return o?.includeHidden ? [...categories, { id: 'old', label: 'Needs / Old (hidden)', isIncome: false }] : categories;
  }
  async transactions(q: { tag?: string; limit: number }) {
    return this.rows.filter(r => !q.tag || (r.notes ?? '').includes(`#${q.tag}`)).slice(0, q.limit);
  }
  async transaction(id: string) { return this.rows.find(r => r.id === id); }
  async update(id: string, fields: { category?: string | null; notes?: string }) {
    this.updates.push({ id, fields });
    const r = this.rows.find(x => x.id === id)!;
    Object.assign(r, fields);
  }
  payeeList: { id: string; name: string }[] = [];
  async payees() { return this.payeeList; }
  async monthTotals() { return { carryOverIn: 0, income: 0, lastMonthOverspent: 0, budgeted: 0, spent: 0, toBudget: 0 }; }
  async accountBalances() { return []; }
  async firstTransactionMonth() { return null; }
  async rules() { return this.ruleList; }
  async replaceRule(r: NewCuratorRule) {
    const conds = [{ field: 'imported_payee', op: 'is', value: r.importedPayee },
      ...(r.notesContains ? [{ field: 'notes', op: 'contains', value: r.notesContains }] : [])];
    const existing = this.ruleList.find(x => JSON.stringify(x.conditions) === JSON.stringify(conds));
    const actions = [{ field: 'category', op: 'set', value: r.categoryId }];
    if (existing) { existing.actions = actions; return existing.id; }
    const id = `rule${this.ruleList.length + 1}`;
    this.ruleList.push({ id, stage: null, conditionsOp: 'and', conditions: conds, actions });
    return id;
  }
  async deleteRule(id: string) {
    const before = this.ruleList.length;
    this.ruleList = this.ruleList.filter(r => r.id !== id);
    return this.ruleList.length < before;
  }
  excludes: (readonly string[] | undefined)[] = [];
  async spend(q: { exclude?: readonly string[] }) { this.excludes.push(q.exclude); return this.spendRows; }
  async income(q: { exclude?: readonly string[] }) { this.excludes.push(q.exclude); return [{ key: 'sal', label: 'Income / Salary', amount: 1500000 }]; }
  async budgetMonth(month: string) { return { month, toBudget: 0, categories: [] }; }
  async budgetMonths() { return [] as string[]; }
  async accounts() { return [] as { id: string; name: string; offbudget: boolean }[]; }
  async setBudgeted() {}
}

const summary: RunSummary = { synced: true, ok: true, seen: 2, ruleHits: 1, classified: 1, review: 0, settled: 0,
  corrections: 0, promoted: 0, errors: 0 };
let store: FakeStore;
let log: DecisionLog;
let app: ReturnType<typeof createApp>;
const auth = { authorization: 'Bearer secret' };
const json = (body: unknown) => ({ method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(() => {
  store = new FakeStore();
  log = new DecisionLog(mkdtempSync(join(tmpdir(), 'curator-http-')));
  app = createApp({ store, log, vocab, reviewPayees: new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab),
    cfg: { token: 'secret', currency: 'ILS' }, classifierName: 'fake',
    runNow: async () => summary, versions: { curator: '0.1.0', actualApi: '26.10.0', server: '26.10.0' },
    status: () => ({ lastSyncAt: '2026-10-16T10:00:00Z', lastRunAt: '2026-10-16T10:00:00Z', lastRunOk: true }),
    budget: new BudgetFiles(mkdtempSync(join(tmpdir(), 'curator-budget-'))),
    now: () => new Date('2026-10-16T12:00:00Z') });
});

test('health answers without a bearer; everything else needs the right one', async () => {
  const h = await app.request('/v1/health');
  expect(h.status).toBe(200);
  expect(await h.json()).toMatchObject({ ok: true, pendingReview: 0, classifier: { name: 'fake', reachable: true },
    versions: { curator: '0.1.0', actualApi: '26.10.0', server: '26.10.0' } });
  expect((await app.request('/v1/categories')).status).toBe(401);
  expect((await app.request('/v1/categories', { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  const r = await app.request('/v1/categories', { headers: auth });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ categories });
  expect(await (await app.request('/v1/x', { headers: auth })).json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
});

test('POST /transactions/:id with a category strips #review, writes, logs and makes a human rule on the memo phrase', async () => {
  store.rows.push(row({ id: 'p1', payee: 'PAYBOX', importedPayee: 'PAYBOX', notes: 'לטובת: דנה. #auto #review' }));
  const r = await app.request('/v1/transactions/p1', json({ category: 'gifts' }));
  expect(r.status).toBe(200);
  expect(store.updates).toEqual([{ id: 'p1', fields: { category: 'gifts', notes: 'לטובת: דנה. #auto' } }]);
  expect(store.syncs).toBe(1);
  expect(store.ruleList).toHaveLength(1);
  expect(store.ruleList[0].conditions).toContainEqual({ field: 'notes', op: 'contains', value: 'דנה' });
  expect(await log.rules.originOf('rule1')).toBe('human');
  expect(await log.lastFor('p1')).toMatchObject({ kind: 'settled-review', before: { notes: 'לטובת: דנה. #auto #review' } });
  const body = await r.json();
  expect(body).toMatchObject({ transaction: { id: 'p1', category: 'gifts', tags: ['auto'], memo: 'לטובת: דנה.' }, ruleId: 'rule1' });
});

test('POST /transactions/:id: rule:false makes no rule; tags add/remove; unknown tag and unknown id are rejected', async () => {
  store.rows.push(row({ id: 't1', notes: 'm #auto' }));
  await app.request('/v1/transactions/t1', json({ category: 'coffee', rule: false, tags: { add: ['kids'] } }));
  expect(store.ruleList).toEqual([]);
  expect(store.rows[0].notes).toBe('m #kids #auto');
  expect((await app.request('/v1/transactions/t1', json({ tags: { add: ['nope'] } }))).status).toBe(400);
  expect((await app.request('/v1/transactions/t1', json({ category: 'missing' }))).status).toBe(400);
  expect((await app.request('/v1/transactions/zzz', json({ category: 'coffee' }))).status).toBe(404);
  expect((await app.request('/v1/transactions/t1', json({ category: 5 }))).status).toBe(400);
});

test('report/spend?by=tag returns the #kids row with amount and formatted', async () => {
  store.spendRows = [{ key: 'kids', label: '#kids', amount: -70050 }];
  const r = await app.request('/v1/report/spend?from=2026-10-01&to=2026-10-31&by=tag', { headers: auth });
  expect(await r.json()).toEqual({ from: '2026-10-01', to: '2026-10-31', by: 'tag',
    rows: [{ key: 'kids', label: '#kids', amount: -70050, formatted: '-700.50' }], total: { amount: -70050, formatted: '-700.50' } });
  expect((await app.request('/v1/report/spend?from=bad&to=2026-10-31&by=tag', { headers: auth })).status).toBe(400);
});

test('POST /rules twice with the same conditions yields one rule; DELETE removes it, then 404', async () => {
  const a = await (await app.request('/v1/rules', json({ payee: 'ארומה', category: 'coffee' }))).json();
  const b = await (await app.request('/v1/rules', json({ payee: 'ארומה', category: 'dining', origin: 'bootstrap' }))).json();
  expect(b.id).toBe(a.id);
  const list = await (await app.request('/v1/rules', { headers: auth })).json();
  expect(list.rules).toEqual([{ id: a.id, payee: 'ארומה', category: 'dining', categoryLabel: 'Wants / Dining', categoryHidden: false, origin: 'bootstrap', supported: true,
    conditions: expect.any(Array), actions: expect.any(Array) }]);
  expect((await app.request(`/v1/rules/${a.id}`, { method: 'DELETE', headers: auth })).status).toBe(200);
  expect((await app.request(`/v1/rules/${a.id}`, { method: 'DELETE', headers: auth })).status).toBe(404);
});

test('GET /review: oldest first, with the top-3 candidates from the decision log', async () => {
  store.rows.push(row({ id: 'new', date: '2026-10-12', notes: 'b #auto #review' }), row({ id: 'old', date: '2026-10-01', notes: 'a #auto #review' }));
  await log.append({ at: '2026-10-02T00:00:00Z', txId: 'old', importedPayee: 'ארומה', memo: 'a', amount: -2550, kind: 'review',
    before: { category: null, notes: 'a' }, after: { category: null, notes: 'a #auto #review' }, dryRun: false,
    classification: { category: { id: 'coffee', confidence: 0.5, probabilities: { coffee: 0.5, dining: 0.3, groc: 0.15, gifts: 0.05 } }, tags: {} } as never });
  const body = await (await app.request('/v1/review', { headers: auth })).json();
  expect(body.rows.map((r: { id: string }) => r.id)).toEqual(['old', 'new']);
  expect(body.rows[0].candidates).toEqual([{ id: 'coffee', label: 'Needs / Coffee', p: 0.5 },
    { id: 'dining', label: 'Wants / Dining', p: 0.3 }, { id: 'groc', label: 'Needs / Groceries', p: 0.15 }]);
  expect(body.rows[0].rule).toEqual({ payee: 'ארומה' });
  expect(body.rows[1].candidates).toEqual([]);
});

test('GET /review: reviewSince is the latest review decision time, null without one', async () => {
  store.rows.push(row({ id: 'logged', notes: 'a #auto #review' }), row({ id: 'orphan', notes: 'b #auto #review' }));
  await log.append({ at: '2026-10-02T00:00:00Z', txId: 'logged', importedPayee: 'X', memo: 'a', amount: -100, kind: 'review',
    before: { category: null, notes: 'a' }, after: { category: null, notes: 'a #auto #review' }, dryRun: false });
  const body = await (await app.request('/v1/review', { headers: auth })).json();
  expect(body.rows.find((r: { id: string }) => r.id === 'logged').reviewSince).toBe('2026-10-02T00:00:00Z');
  expect(body.rows.find((r: { id: string }) => r.id === 'orphan').reviewSince).toBeNull();
});

test('POST /curate/run returns the run summary; GET /decisions?since filters', async () => {
  expect(await (await app.request('/v1/curate/run', { method: 'POST', headers: auth })).json()).toEqual(summary);
  await log.append({ at: '2026-10-16T09:00:00Z', txId: 'x', importedPayee: '', memo: '', amount: 0, kind: 'skipped',
    before: { category: null, notes: '' }, dryRun: false });
  expect((await (await app.request('/v1/decisions?since=2026-10-16T08:00:00Z', { headers: auth })).json()).decisions).toHaveLength(1);
  expect((await (await app.request('/v1/decisions?since=2026-10-16T10:00:00Z', { headers: auth })).json()).decisions).toHaveLength(0);
});

test('openapi.yaml documents every route the app registers', () => {
  const spec = parse(readFileSync('openapi.yaml', 'utf8')) as { paths: Record<string, Record<string, unknown>> };
  const documented = new Set(Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map(m => `${m.toUpperCase()} ${p}`)));
  const registered = app.routes.filter(r => r.method !== 'ALL')
    .map(r => `${r.method} ${r.path.replace(/:(\w+)/g, '{$1}')}`);
  expect(registered.length).toBeGreaterThan(10);
  for (const r of registered) expect(documented, r).toContain(r);
});

test('a failed transaction write gets an error line after the settled-review claim', async () => { // review #3/#11
  store.rows.push(row({ id: 'f1', notes: 'm #auto #review' }));
  store.update = async () => { throw new Error('batch already started'); };
  const err = (await import('vitest')).vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = await app.request('/v1/transactions/f1', json({ category: 'coffee', rule: false }));
  err.mockRestore();
  expect(r.status).toBe(500);
  expect(await log.lastFor('f1')).toMatchObject({ kind: 'error', reason: expect.stringContaining('write failed') });
});

test('reports pass the configured exclusions to the store as ids and name them in the reply', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const ex = createApp({ store, log, vocab, reviewPayees: new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab),
    cfg: { token: 'secret', currency: 'ILS', reportExclude: ['Wants / Gifts', 'dining', 'Nope / Typo'] },
    classifierName: 'fake', runNow: async () => summary, versions: { curator: '0', actualApi: '0', server: '0' },
    status: () => ({}), budget: new BudgetFiles(mkdtempSync(join(tmpdir(), 'curator-budget-'))),
    now: () => new Date('2026-10-16T12:00:00Z') });
  const spend = await (await ex.request('/v1/report/spend?from=2026-10-01&to=2026-10-31', { headers: auth })).json();
  expect(spend.excluded).toEqual(['Wants / Gifts', 'Wants / Dining']);
  const income = await (await ex.request('/v1/report/income?from=2026-10-01&to=2026-10-31', { headers: auth })).json();
  expect(income.excluded).toEqual(['Wants / Gifts', 'Wants / Dining']);
  const cmp = await (await ex.request('/v1/report/compare', { headers: auth })).json();
  expect(cmp.excluded).toEqual(['Wants / Gifts', 'Wants / Dining']);
  expect(store.excludes).toEqual(Array(4).fill(['gifts', 'dining']));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Nope / Typo'));
  warn.mockRestore();
});

test('with no exclusions configured, reports carry no excluded field', async () => {
  const spend = await (await app.request('/v1/report/spend?from=2026-10-01&to=2026-10-31', { headers: auth })).json();
  expect(spend).not.toHaveProperty('excluded');
  expect(store.excludes).toEqual([[]]);
});

test('GET /rules marks a rule whose category is hidden', async () => {
  store.ruleList.push({ id: 'h', stage: null, conditionsOp: 'and', conditions: [{ field: 'imported_payee', op: 'is', value: 'X' }],
    actions: [{ field: 'category', op: 'set', value: 'old' }] });
  await app.request('/v1/rules', json({ payee: 'ארומה', category: 'coffee' }));
  const { rules } = await (await app.request('/v1/rules', { headers: auth })).json();
  expect(rules.find((r: { id: string }) => r.id === 'h')).toMatchObject({ categoryLabel: 'Needs / Old (hidden)', categoryHidden: true });
  expect(rules.find((r: { id: string }) => r.id !== 'h')).toMatchObject({ categoryHidden: false });
});

test('GET /review carries why the row is in review', async () => {
  store.rows.push(row({ id: 'h', notes: 'x #auto #review' }));
  await log.append({ at: '2026-10-02T00:00:00Z', txId: 'h', importedPayee: 'ארומה', memo: 'x', amount: -2550, kind: 'review',
    before: { category: 'old', notes: 'x' }, after: { category: null, notes: 'x #auto #review' }, dryRun: false,
    reason: 'category Needs / Old (hidden) is hidden' });
  const { rows } = await (await app.request('/v1/review', { headers: auth })).json();
  expect(rows[0]).toMatchObject({ id: 'h', reviewReason: 'category Needs / Old (hidden) is hidden' });
});

// ---- always-review payees
const mkApp = (rp: ReviewPayees, v = vocab) => createApp({ store, log, vocab: v, reviewPayees: rp, cfg: { token: 'secret', currency: 'ILS' },
  classifierName: 'fake', runNow: async () => summary, versions: { curator: '0.1.0', actualApi: '26.10.0', server: '26.10.0' },
  status: () => ({}), budget: new BudgetFiles(mkdtempSync(join(tmpdir(), 'curator-budget-'))), now: () => new Date('2026-10-16T12:00:00Z') });
const payeeRule = (id: string, payee: string, cat = 'coffee', memo?: string): CuratorRule => ({ id, stage: null, conditionsOp: 'and',
  conditions: [{ field: 'imported_payee', op: 'is', value: payee }, ...(memo ? [{ field: 'notes', op: 'contains', value: memo }] : [])],
  actions: [{ field: 'category', op: 'set', value: cat }] });

test('review-payees: GET lists config and api entries; POST adds and deletes only the plain payee rules', async () => {
  const v = parseVocabulary(`
tags:
  - { tag: kids, meaning: for a child }
reviewPayees: [Config Co]
`);
  const rp = new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), v);
  const a = mkApp(rp, v);
  store.rows.push(row({ id: 'seen1', importedPayee: 'היי ביז בע"מ' }));
  store.ruleList.push(payeeRule('r1', 'היי ביז בע"מ'), payeeRule('r2', 'היי ביז בע"מ', 'gifts', 'דנה'), payeeRule('r3', 'ארומה'),
    payeeRule('r4', ' היי ביז בע"מ ', 'dining'));
  for (const id of ['r1', 'r4']) await log.rules.record(id, 'human', { importedPayee: 'x' });
  const syncs = store.syncs;
  const r = await a.request('/v1/review-payees', json({ payee: 'היי ביז בע"מ  ', by: 'shai' }));
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ payee: 'היי ביז בע"מ', added: true,
    deletedRules: [{ id: 'r1', kind: 'imported_payee', categoryLabel: 'Needs / Coffee' }, { id: 'r4', kind: 'imported_payee', categoryLabel: 'Wants / Dining' }],
    otherRules: [{ id: 'r2', conditions: expect.any(Array) }] });
  expect(store.ruleList.map(x => x.id)).toEqual(['r2', 'r3']);
  expect(store.syncs).toBe(syncs + 1);
  expect(await log.rules.originOf('r1')).toBeUndefined();
  const list = await (await a.request('/v1/review-payees', { headers: auth })).json();
  expect(list.payees).toEqual([{ payee: 'Config Co', source: 'config' },
    { payee: 'היי ביז בע"מ', source: 'api', by: 'shai', at: '2026-10-16T12:00:00.000Z' }]);
  const again = await (await a.request('/v1/review-payees', json({ payee: 'היי ביז בע"מ', by: 'shai' }))).json();
  expect(again).toMatchObject({ added: false });
  expect((await a.request('/v1/review-payees', json({ payee: '  ', by: 'shai' }))).status).toBe(400);
  expect((await a.request('/v1/review-payees', json({ payee: 'x' }))).status).toBe(400);
  expect((await a.request('/v1/review-payees', { headers: {} })).status).toBe(401);
});

test('review-payees: DELETE removes api entries; 404 when absent; 409 config_payee for a config one', async () => {
  const v = parseVocabulary(`
tags:
  - { tag: kids, meaning: for a child }
reviewPayees: [Config Co]
`);
  const a = mkApp(new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), v), v);
  store.rows.push(row({ id: 'seen1', importedPayee: 'היי ביז בע"מ' }));
  await a.request('/v1/review-payees', json({ payee: 'היי ביז בע"מ', by: 'shai' }));
  const del = (p: string) => a.request(`/v1/review-payees/${encodeURIComponent(p)}`, { method: 'DELETE', headers: auth });
  const ok = await del('היי ביז בע"מ');
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ removed: 'היי ביז בע"מ' });
  expect((await del('היי ביז בע"מ')).status).toBe(404);
  const cfgRes = await del('config co');
  expect(cfgRes.status).toBe(409);
  expect((await cfgRes.json()).error.code).toBe('config_payee');
});

test('POST /transactions/:id for an always-review payee: category set, no rule, ruleSkipped; generic payee still gets a memo rule', async () => {
  const v = parseVocabulary(`
tags:
  - { tag: kids, meaning: for a child }
genericPayees: [PAYBOX]
reviewPayees: [PAYBOX]
`);
  const rp = new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), v);
  const a = mkApp(rp, v);
  store.rows.push(row({ id: 'seen1', importedPayee: 'היי ביז' }));
  await a.request('/v1/review-payees', json({ payee: 'היי ביז', by: 'shai' }));
  store.rows.push(row({ id: 'h1', payee: 'Hi Biz', importedPayee: 'היי ביז ', notes: 'm #auto #review' }),
    row({ id: 'b1', payee: 'PAYBOX', importedPayee: 'PAYBOX', notes: 'לטובת: דנה.' }));
  const r = await a.request('/v1/transactions/h1', json({ category: 'gifts' }));
  const body = await r.json();
  expect(body.ruleSkipped).toBe('review_payee');
  expect(body.ruleId).toBeUndefined();
  expect(store.ruleList).toEqual([]);
  expect(store.rows.find(x => x.id === 'h1')).toMatchObject({ category: 'gifts' });
  // a generic payee that is also always-review keeps its memo rule
  const g = await (await a.request('/v1/transactions/b1', json({ category: 'gifts' }))).json();
  expect(g.ruleId).toBeDefined();
  expect(g.ruleSkipped).toBeUndefined();
  // rule:false is not "skipped"
  store.rows.push(row({ id: 'h2', importedPayee: 'היי ביז' }));
  expect((await (await a.request('/v1/transactions/h2', json({ category: 'gifts', rule: false }))).json()).ruleSkipped).toBeUndefined();
});

test('POST /rules: a plain payee rule for an always-review payee is 409 review_payee; a memo rule is allowed', async () => {
  const rp = new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab);
  const a = mkApp(rp);
  store.rows.push(row({ id: 'seen1', importedPayee: 'היי ביז' }));
  await a.request('/v1/review-payees', json({ payee: 'היי ביז', by: 'shai' }));
  const bad = await a.request('/v1/rules', json({ payee: ' היי ביז ', category: 'coffee' }));
  expect(bad.status).toBe(409);
  expect((await bad.json()).error.code).toBe('review_payee');
  expect((await a.request('/v1/rules', json({ payee: 'היי ביז', notesContains: 'x', category: 'coffee' }))).status).toBe(200);
  expect((await a.request('/v1/rules', json({ payee: 'ארומה', category: 'coffee' }))).status).toBe(200);
});

test('transaction and review views expose the imported payee beside the Actual payee name', async () => {
  store.rows.push(row({ id: 'v1', payee: 'Hi Biz', importedPayee: 'היי ביז בע"מ', notes: '#review' }));
  const rv = await (await app.request('/v1/review', { headers: auth })).json();
  expect(rv.rows[0]).toMatchObject({ payee: 'Hi Biz', importedPayee: 'היי ביז בע"מ' });
  const tx = await (await app.request('/v1/transactions?from=2026-10-01', { headers: auth })).json();
  expect(tx.transactions[0]).toMatchObject({ payee: 'Hi Biz', importedPayee: 'היי ביז בע"מ' });
});

test('review-payees POST: a deleteRule that throws still pushes what was deleted and reports it; a false return is reported', async () => {
  const rp = new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab);
  const a = mkApp(rp);
  store.rows.push(row({ id: 'seen1', importedPayee: 'X' }));
  store.ruleList.push(payeeRule('r1', 'X', 'coffee'), payeeRule('r2', 'X', 'gifts'), payeeRule('r3', 'X', 'dining'), payeeRule('r4', 'X', 'groc'));
  const real = store.deleteRule.bind(store);
  store.deleteRule = async (id: string) => { if (id === 'r2') return false; if (id === 'r3') throw new Error('boom'); return real(id); };
  const syncs = store.syncs;
  const res = await a.request('/v1/review-payees', json({ payee: 'X', by: 'shai' }));
  expect(res.status).toBe(502);
  const body = await res.json();
  expect(body.error.code).toBe('partial_delete');
  expect(body).toMatchObject({ payee: 'X', added: true, deletedRules: [{ id: 'r1', kind: 'imported_payee', categoryLabel: 'Needs / Coffee' }],
    failedRule: { id: 'r3' }, notDeleted: [{ id: 'r2' }] });
  expect(store.syncs).toBe(syncs + 1);
  // no throw: a false return shows up as notDeleted in a 200
  store.deleteRule = async (id: string) => (id === 'r4' ? false : real(id));
  const ok = await (await a.request('/v1/review-payees', json({ payee: 'X', by: 'shai' }))).json();
  expect(ok).toMatchObject({ added: false, deletedRules: [{ id: 'r2' }, { id: 'r3' }], notDeleted: [{ id: 'r4' }] });
});

const idRule = (id: string, payeeId: string, cat = 'groc'): CuratorRule => ({ id, stage: null, conditionsOp: 'and',
  conditions: [{ field: 'payee', op: 'is', value: payeeId }], actions: [{ field: 'category', op: 'set', value: cat }] });

test('review-payees POST: also deletes the single-condition payee-id rule whose payee name matches; lists multi-condition mentions as otherRules', async () => {
  const a = mkApp(new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab));
  store.rows.push(row({ id: 'seen1', importedPayee: 'היי ביז בע"מ' }));
  store.payeeList = [{ id: 'p-hb', name: 'היי  ביז בע"מ ' }, { id: 'p-other', name: 'ארומה' }];
  store.ruleList.push(payeeRule('ae', 'היי ביז בע"מ', 'groc'), idRule('pid', 'p-hb'), idRule('other', 'p-other', 'coffee'),
    { ...idRule('multi', 'p-hb'), conditions: [{ field: 'payee', op: 'is', value: 'p-hb' }, { field: 'amount', op: 'lt', value: 0 }] },
    payeeRule('memo', 'היי ביז בע"מ', 'gifts', 'דנה'));
  const body = await (await a.request('/v1/review-payees', json({ payee: 'היי ביז בע"מ', by: 'shai' }))).json();
  expect(body.deletedRules).toEqual([{ id: 'ae', kind: 'imported_payee', categoryLabel: 'Needs / Groceries' },
    { id: 'pid', kind: 'payee_id', categoryLabel: 'Needs / Groceries' }]);
  expect(body.otherRules.map((r: { id: string }) => r.id)).toEqual(['multi', 'memo']);
  expect(body.otherRules[0].conditions).toHaveLength(2);
  expect(store.ruleList.map(r => r.id)).toEqual(['other', 'multi', 'memo']);
});

test('review-payees POST: 404 unknown_payee when no transaction in the last 365 days has that imported payee', async () => {
  const rp = new ReviewPayees(mkdtempSync(join(tmpdir(), 'rp-')), vocab);
  const a = mkApp(rp);
  store.rows.push(row({ id: 's1', payee: 'Display Name', importedPayee: 'היי ביז בע"מ' }));
  const bad = await a.request('/v1/review-payees', json({ payee: 'Display Name', by: 'shai' }));
  expect(bad.status).toBe(404);
  expect((await bad.json()).error.code).toBe('unknown_payee');
  expect(rp.list().filter(p => p.source === 'api')).toEqual([]);
  expect((await a.request('/v1/review-payees', json({ payee: ' היי  ביז בע"מ', by: 'shai' }))).status).toBe(200);
});

test('GET /rules: a payee-id rule carries payeeName', async () => {
  store.payeeList = [{ id: 'p-hb', name: 'היי ביז' }];
  store.ruleList.push(idRule('pid', 'p-hb'), idRule('gone', 'p-missing'));
  const { rules } = await (await app.request('/v1/rules', { headers: auth })).json();
  expect(rules.find((r: { id: string }) => r.id === 'pid').payeeName).toBe('היי ביז');
  expect(rules.find((r: { id: string }) => r.id === 'gone').payeeName).toBeUndefined();
});

test('a malformed query parameter is named in the 400, not called the body', async () => {
  for (const [path, name] of [['/v1/report/compare?period=week', 'period'], ['/v1/decisions?since=x', 'since']] as const) {
    const r = await app.request(path, { headers: auth });
    expect(r.status, path).toBe(400);
    const { error } = (await r.json()) as { error: { code: string; message: string } };
    expect(error.code, path).toBe('bad_request');
    expect(error.message, path).toMatch(new RegExp(`^${name}: `));
  }
});
