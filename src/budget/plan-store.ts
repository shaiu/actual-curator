import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { type Earmark, earmarkSchema, planSchema, type Plan } from './types.ts';

const entryBase = { at: z.string(), month: z.string(), approvedBy: z.string(), outcome: z.literal('unconfirmed').optional() };
const journalEntry = z.discriminatedUnion('op', [
  z.object({ ...entryBase, op: z.literal('apply'), added: z.record(z.string(), z.number().int()) }),
  z.object({ ...entryBase, op: z.literal('move'), from: z.string(), to: z.string(), amount: z.number().int() }),
]);
/** One apply or move from `writes.jsonl`. Amounts in minor units. */
export type JournalEntry = z.output<typeof journalEntry>;

export type BudgetState = { acked: Record<string, string /* iso */> };

/** File-backed budget state under `<dataDir>/budget/`. JSON files are written to *.tmp, then renamed. */
export class BudgetFiles {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'budget');
  }

  private path(name: string): string {
    mkdirSync(this.dir, { recursive: true });
    return join(this.dir, name);
  }

  private writeAtomic(name: string, data: unknown): void {
    const file = this.path(name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    renameSync(tmp, file);
  }

  private append(name: string, entry: object): void {
    appendFileSync(this.path(name), `${JSON.stringify(entry)}\n`);
  }

  plan(): Plan | null {
    const file = join(this.dir, 'plan.json');
    if (!existsSync(file)) return null;
    return planSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  }

  savePlan(plan: Plan, meta: { by: string; why: string }, at: Date): void {
    this.writeAtomic('plan.json', plan);
    this.append('plan-history.jsonl', { at: at.toISOString(), by: meta.by, why: meta.why, plan });
  }

  /** When the plan was first saved (first parseable plan-history line), or null if never. */
  firstSavedAt(): Date | null {
    const file = join(this.dir, 'plan-history.jsonl');
    if (!existsSync(file)) return null;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        const at = new Date((JSON.parse(line) as { at?: string }).at ?? NaN);
        if (!Number.isNaN(at.getTime())) return at;
      } catch { /* a corrupt line is skipped */ }
    }
    return null;
  }

  journal(entry: object, at: Date): void {
    this.append('writes.jsonl', { at: at.toISOString(), ...entry });
  }

  /** Every readable journal entry, oldest first. A corrupt or half-written line is skipped. */
  writes(): JournalEntry[] {
    const file = join(this.dir, 'writes.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').flatMap(line => {
      try {
        const parsed = journalEntry.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });
  }

  /**
   * Every earmark, open or not. A missing file is []. A damaged file throws: dropping an earmark silently would let
   * the same money be promised twice.
   */
  earmarks(): Earmark[] {
    const file = join(this.dir, 'earmarks.json');
    if (!existsSync(file)) return [];
    try {
      return z.array(earmarkSchema).parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch (e) {
      // A ZodError would be shown as a 400 bad_request, as if the caller's query were wrong. A damaged file is a server fault.
      if (e instanceof z.ZodError) throw new Error(`earmarks.json is damaged: ${e.issues.map(i => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`);
      throw e;
    }
  }

  saveEarmarks(list: Earmark[]): void {
    this.writeAtomic('earmarks.json', list);
  }

  state(): BudgetState {
    const file = join(this.dir, 'state.json');
    if (!existsSync(file)) return { acked: {} };
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<BudgetState>;
    return { acked: raw.acked ?? {} };
  }

  ack(ids: string[], at: Date): void {
    const state = this.state();
    for (const id of ids) state.acked[id] = at.toISOString();
    this.writeAtomic('state.json', state);
  }
}
