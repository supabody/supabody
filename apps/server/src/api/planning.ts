import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.js";
import { goals, trainingPlans } from "../db/schema/index.js";
import { addDays, localDateInZone } from "../ingest/time.js";
import { encodeWorkoutFit } from "../planning/fit.js";
import { getProjectedLoad } from "../planning/projection.js";
import { pushable } from "../planning/push.js";
import { currentPlan, getPlanned, goalView, listGoals, listPlanned, listPlans, planView, summariseCompliance, thresholdLookup, weeklyCompliance } from "../planning/store.js";
import { listActivities } from "../read/activities.js";
import type { AppEnv } from "./context.js";
import { readProfile } from "./profile.js";

const isDate = (value: string | undefined): value is string => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value));
const isUuid = (value: string | undefined): value is string => Boolean(value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value));

/**
 * Read-only plan data for the calendar and plan pages. There are no write
 * routes: goals, plans and planned workouts change only through the assistant.
 */
export function planRoutes(db: Db) {
  const todayOf = async (userId: string) => localDateInZone(new Date(), (await readProfile(db, userId)).timeZone);

  return new Hono<AppEnv>()
    .get("/calendar", async (c) => {
      const userId = c.get("user").id;
      const today = await todayOf(userId);
      const from = isDate(c.req.query("from")) ? c.req.query("from")! : addDays(today, -14);
      const requested = isDate(c.req.query("to")) ? c.req.query("to")! : addDays(from, 41);
      // At most 62 days per request: enough for a month view with its edge weeks.
      const to = requested < from ? from : requested > addDays(from, 61) ? addDays(from, 61) : requested;
      const [planned, activities, allGoals] = await Promise.all([
        listPlanned(db, userId, { from, to }),
        listActivities(db, userId, { from, to, limit: 500 }),
        listGoals(db, userId, today, { includePast: true }),
      ]);
      return c.json({ from, to, today, planned, activities: activities.activities, goals: allGoals.filter((goal) => goal.date !== null && goal.date >= from && goal.date <= to) });
    })
    .get("/overview", async (c) => {
      const userId = c.get("user").id;
      const today = await todayOf(userId);
      const id = c.req.query("planId");
      const plans = await listPlans(db, userId);
      const [row] = isUuid(id) ? await db.select().from(trainingPlans).where(and(eq(trainingPlans.id, id), eq(trainingPlans.userId, userId))) : [];
      if (id && !row) return c.json({ error: "not_found" }, 404);
      const plan = row ? planView(row) : await currentPlan(db, userId, today);
      const upcomingGoals = await listGoals(db, userId, today);
      if (!plan) return c.json({ today, plans, plan: null, goal: null, totals: null, weeks: [], workouts: [], goals: upcomingGoals, projection: null });
      const workouts = await listPlanned(db, userId, { planId: plan.id });
      const [goal] = plan.goalId ? await db.select().from(goals).where(and(eq(goals.id, plan.goalId), eq(goals.userId, userId))) : [];
      const horizon = plan.endDate > today ? (plan.endDate > addDays(today, 41) ? addDays(today, 41) : plan.endDate) : null;
      return c.json({
        today,
        plans,
        plan,
        goal: goal ? goalView(goal, today) : null,
        totals: summariseCompliance(workouts),
        weeks: weeklyCompliance(workouts),
        workouts,
        goals: upcomingGoals,
        projection: horizon ? await getProjectedLoad(db, userId, today, horizon) : null,
      });
    })
    .get("/workouts/:id", async (c) => {
      const id = c.req.param("id");
      const workout = isUuid(id) ? await getPlanned(db, c.get("user").id, id) : null;
      if (!workout) return c.json({ error: "not_found" }, 404);
      const thresholds = (await thresholdLookup(db, c.get("user").id))(workout.date);
      return c.json({ ...workout, thresholds });
    })
    .get("/workouts/:id/fit", async (c) => {
      const id = c.req.param("id");
      const userId = c.get("user").id;
      const workout = isUuid(id) ? await getPlanned(db, userId, id) : null;
      if (!workout) return c.json({ error: "not_found" }, 404);
      if (!workout.blocks?.length) return c.json({ error: "no_steps", message: "This workout has no steps, so there is nothing a device could follow." }, 409);
      const { file } = encodeWorkoutFit(pushable(workout, (await thresholdLookup(db, userId))(workout.date)));
      const filename = `${workout.date}-${workout.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "workout"}.fit`;
      return new Response(new Uint8Array(file), { headers: { "content-type": "application/vnd.ant.fit", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" } });
    });
}
