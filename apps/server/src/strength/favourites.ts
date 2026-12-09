import { type StrengthPrescription, countSets } from "@supabody/shared";
import { and, desc, eq } from "drizzle-orm";
import { workoutTemplates } from "../db/schema/index.js";
import { type ToolContext, audit } from "../mcp/context.js";
import { readBlocks, snapshotTemplate, strengthOf } from "../planning/store.js";
import { resolvePrescription, writeStrength } from "../planning/strength.js";
import { SessionError } from "./session.js";

/**
 * Saved strength workouts ("favourites"): workout templates in the user's library, the same ones
 * the assistant lists with list_workout_templates. Saving and removing are undoable.
 */

export interface Favourite {
  id: string;
  name: string;
  description: string | null;
  exerciseCount: number;
  setCount: number;
  strength: StrengthPrescription;
  updatedAt: string;
}

export async function listFavourites(ctx: ToolContext): Promise<Favourite[]> {
  const rows = await ctx.db
    .select()
    .from(workoutTemplates)
    .where(and(eq(workoutTemplates.userId, ctx.userId), eq(workoutTemplates.inLibrary, true), eq(workoutTemplates.subSport, "strength_training")))
    .orderBy(desc(workoutTemplates.updatedAt));
  const blocks = await readBlocks(ctx.db, rows.map((row) => row.id));
  return rows.flatMap((row) => {
    const strength = strengthOf(row.subSport, row, blocks.get(row.id) ?? null);
    if (!strength?.length) return [];
    return [{ id: row.id, name: row.name, description: row.description, exerciseCount: strength.length, setCount: countSets(strength), strength, updatedAt: row.updatedAt.toISOString() }];
  });
}

export async function saveFavourite(ctx: ToolContext, input: { name: string; description?: string | null | undefined; strength: StrengthPrescription }): Promise<{ id: string; changeId: number }> {
  const { db, userId } = ctx;
  const id = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(workoutTemplates)
      .values({ userId, name: input.name.slice(0, 120), description: input.description ?? null, sport: "training", subSport: "strength_training", inLibrary: true })
      .returning({ id: workoutTemplates.id });
    await writeStrength(tx, row!.id, resolvePrescription(input.strength));
    return row!.id;
  });
  const after = await snapshotTemplate(db, userId, id);
  const changeId = await audit(ctx, { tool: "web: save workout", entityType: "workout_template", entityId: id, action: "create", after });
  return { id, changeId };
}

/** Takes a saved workout out of the library. Planned workouts that use it keep it. */
export async function removeFavourite(ctx: ToolContext, id: string): Promise<{ changeId: number }> {
  const { db, userId } = ctx;
  const before = await snapshotTemplate(db, userId, id);
  if (!before || !before.row.inLibrary) throw new SessionError(404, "not_found", "That saved workout is not there any more.");
  await db.update(workoutTemplates).set({ inLibrary: false, updatedAt: new Date() }).where(and(eq(workoutTemplates.id, id), eq(workoutTemplates.userId, userId)));
  const after = await snapshotTemplate(db, userId, id);
  const changeId = await audit(ctx, { tool: "web: remove saved workout", entityType: "workout_template", entityId: id, action: "update", before, after });
  return { changeId };
}
