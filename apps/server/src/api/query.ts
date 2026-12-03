import type { Context } from "hono";
import { z } from "zod";

/** A local calendar date written YYYY-MM-DD that really exists (no 30 February). */
export const localDateParam = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "not a calendar date");

/** A whole number of days given in the query string, within bounds, with a default when left out. */
export const daysParam = (max: number, fallback: number) => z.coerce.number().int().min(1).max(max).default(fallback);

/** Parses the query string with a Zod schema; returns a 400 response when it does not match. */
export function parseQuery<T extends z.ZodType>(c: Context, schema: T): { ok: true; data: z.infer<T> } | { ok: false; response: Response } {
  const result = schema.safeParse(c.req.query());
  if (result.success) return { ok: true, data: result.data };
  const issues = result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
  return { ok: false, response: c.json({ error: "invalid_query", issues }, 400) };
}
