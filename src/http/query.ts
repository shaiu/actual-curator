import type { Context } from 'hono';
import { z } from 'zod';

/**
 * Parses one query parameter with its name as the issue path, so app.ts's 400 says `month: …` rather than `body: …`
 * (a bare `schema.parse(value)` has an empty path).
 */
export const queryParam = <T extends z.ZodType>(c: Context, name: string, schema: T): z.output<T> =>
  z.object({ [name]: schema }).parse({ [name]: c.req.query(name) })[name] as z.output<T>;
