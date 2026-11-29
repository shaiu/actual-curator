import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { BudgetFiles } from '../../src/budget/plan-store.ts';
import { type Earmark, planSchema } from '../../src/budget/types.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'budget-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const plan = planSchema.parse({
  version: 1,
  categories: [{ categoryId: 'rent', kind: 'fixed', priority: 1, amount: 4000 }],
  incomeSources: [{ name: 'Salary', payee: 'Acme', expectedAmount: 20000, expectedDay: 10 }],
});

test('plan() on an empty dir is null', () => expect(new BudgetFiles(dir).plan()).toBeNull());

test('a plan.json written with version 1 loads as version 2', () => {
  const f = new BudgetFiles(dir);
  f.savePlan(plan, { by: 'test', why: 'init' }, new Date('2026-11-20T10:00:00Z'));
  const file = join(dir, 'budget', 'plan.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"version": 2', '"version": 1'));
  expect(readFileSync(file, 'utf8')).toContain('"version": 1');
  expect(f.plan()).toEqual(plan);
  expect(f.plan()?.version).toBe(2);
});

test('savePlan then plan() round-trips', () => {
  const f = new BudgetFiles(dir);
  f.savePlan(plan, { by: 'test', why: 'init' }, new Date('2026-11-20T10:00:00Z'));
  expect(f.plan()).toEqual(plan);
});

test('plan-history.jsonl has one {at,by,why,plan} line per save', () => {
  const f = new BudgetFiles(dir);
  f.savePlan(plan, { by: 'a', why: 'one' }, new Date('2026-11-20T10:00:00Z'));
  f.savePlan(plan, { by: 'b', why: 'two' }, new Date('2026-11-21T10:00:00Z'));
  const lines = readFileSync(join(dir, 'budget', 'plan-history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { at: '2026-11-20T10:00:00.000Z', by: 'a', why: 'one', plan },
    { at: '2026-11-21T10:00:00.000Z', by: 'b', why: 'two', plan },
  ]);
});

test('journal appends to writes.jsonl', () => {
  const f = new BudgetFiles(dir);
  f.journal({ kind: 'apply', n: 1 }, new Date('2026-11-20T10:00:00Z'));
  f.journal({ kind: 'move', n: 2 }, new Date('2026-11-20T11:00:00Z'));
  const lines = readFileSync(join(dir, 'budget', 'writes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(lines).toEqual([
    { at: '2026-11-20T10:00:00.000Z', kind: 'apply', n: 1 },
    { at: '2026-11-20T11:00:00.000Z', kind: 'move', n: 2 },
  ]);
});

test('state() defaults empty; ack records the iso time and keeps earlier acks', () => {
  const f = new BudgetFiles(dir);
  expect(f.state()).toEqual({ acked: {} });
  f.ack(['a'], new Date('2026-11-20T10:00:00Z'));
  f.ack(['b'], new Date('2026-11-21T10:00:00Z'));
  expect(f.state().acked).toEqual({ a: '2026-11-20T10:00:00.000Z', b: '2026-11-21T10:00:00.000Z' });
});

test('no *.tmp file is left behind', () => {
  const f = new BudgetFiles(dir);
  f.savePlan(plan, { by: 'a', why: 'x' }, new Date());
  f.ack(['a'], new Date());
  expect(readdirSync(join(dir, 'budget')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
});

test('firstSavedAt: null before any save, then the first history line', () => {
  const f = new BudgetFiles(dir);
  expect(f.firstSavedAt()).toBeNull();
  f.savePlan(plan, { by: 'a', why: 'one' }, new Date('2026-11-20T10:00:00Z'));
  f.savePlan(plan, { by: 'a', why: 'two' }, new Date('2026-11-25T10:00:00Z'));
  expect(f.firstSavedAt()?.toISOString()).toBe('2026-11-20T10:00:00.000Z');
});

test('firstSavedAt skips a corrupt first line', () => {
  const f = new BudgetFiles(dir);
  f.savePlan(plan, { by: 'a', why: 'one' }, new Date('2026-11-20T10:00:00Z'));
  const file = join(dir, 'budget', 'plan-history.jsonl');
  writeFileSync(file, `{not json\n{"at":"nope"}\n${readFileSync(file, 'utf8')}`);
  expect(f.firstSavedAt()?.toISOString()).toBe('2026-11-20T10:00:00.000Z');
  writeFileSync(file, 'garbage\n');
  expect(f.firstSavedAt()).toBeNull();
});

const mark = (id: string, over: Partial<Earmark> = {}): Earmark => ({ earmarkId: id, createdAt: '2026-11-10T09:00:00Z', amount: 40000,
  label: 'Bike', categoryId: 'rent', source: 'line', by: 'a', expires: '2026-12-31', ...over });

test('earmarks() is [] before any save, then round-trips what saveEarmarks wrote', () => {
  const f = new BudgetFiles(dir);
  expect(f.earmarks()).toEqual([]);
  const list = [mark('em-0123456789'), mark('em-abcdef0123', { source: 'year', categoryId: null,
    closed: { at: '2026-11-12T00:00:00Z', by: 'b', reason: 'bought' } })];
  f.saveEarmarks(list);
  expect(f.earmarks()).toEqual(list);
  expect(readFileSync(join(dir, 'budget', 'earmarks.json'), 'utf8')).toContain('em-0123456789');
});

test('saveEarmarks writes atomically: no *.tmp is left and a second save replaces the first', () => {
  const f = new BudgetFiles(dir);
  f.saveEarmarks([mark('em-0123456789')]);
  f.saveEarmarks([]);
  expect(f.earmarks()).toEqual([]);
  expect(readdirSync(join(dir, 'budget')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
});

test('a damaged earmarks file is an error, never an empty list that would promise the same money twice', () => {
  const f = new BudgetFiles(dir);
  f.saveEarmarks([mark('em-0123456789')]);
  writeFileSync(join(dir, 'budget', 'earmarks.json'), '[{"earmarkId":"x"}]');
  expect(() => f.earmarks()).toThrow();
});
