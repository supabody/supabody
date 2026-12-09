import { DAILY_GOALS, type GoalLine } from "@supabody/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { api } from "../api.js";
import { dateLabel } from "../format.js";
import { addDays } from "../hooks.js";
import type { MealPlanDay, PlannedMeal } from "../nutritionApi.js";
import { MEAL_NAMES, NutritionNav, statusText } from "./NutritionPage.js";
import { LoadError, Loading } from "./parts.js";

const DASH = "–";
const amount = (value: number | null | undefined, unit: string) => (value === null || value === undefined ? DASH : `${value.toLocaleString(undefined, { maximumFractionDigits: 0 })} ${unit}`);
const GOAL_LABEL = Object.fromEntries(DAILY_GOALS.map((goal) => [goal.key, goal.label])) as Record<GoalLine["key"], string>;
const STATE: Record<PlannedMeal["state"], string | null> = { planned: null, logged: "Logged", missed: "Not logged" };

function PlannedRow({ meal, withDate }: { meal: PlannedMeal; withDate?: boolean }) {
  const when = [withDate ? dateLabel(meal.date, "short") : null, meal.time].filter(Boolean).join(", ");
  const kind = meal.mealType === "other" ? null : MEAL_NAMES[meal.mealType].toLowerCase();
  const items = meal.itemised ? meal.items.map((item) => (item.quantity === null ? item.name : `${item.name} (${item.quantity.toLocaleString()} ${item.unit ?? ""})`.replace(" )", ")"))).join(", ") : null;
  return (
    <TableRow>
      <TableCell className="whitespace-normal">
        <span className="font-medium">{meal.name}</span>
        {STATE[meal.state] && (
          <Badge variant={meal.state === "missed" ? "outline" : "secondary"} className="ml-2">
            {STATE[meal.state]}
          </Badge>
        )}
        <div className="text-muted-foreground text-sm">{[when || "Sometime that day", kind].filter(Boolean).join(", ")}</div>
        {items && <div className="text-muted-foreground text-sm">{items}</div>}
        {meal.note && <div className="text-muted-foreground text-sm">{meal.note}</div>}
      </TableCell>
      <TableCell className="text-right align-top">{amount(meal.totals.energyKcal, "kcal")}</TableCell>
      <TableCell className="text-right align-top">{amount(meal.totals.proteinG, "g")} protein</TableCell>
    </TableRow>
  );
}

function PlanDay({ day, today }: { day: MealPlanDay; today: string }) {
  const projection = day.projection;
  return (
    <Card role="region" aria-label={dateLabel(day.date)}>
      <CardHeader>
        <CardTitle>
          <h2 className="m-0 text-lg">{day.date === today ? `Today, ${dateLabel(day.date)}` : dateLabel(day.date)}</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Table>
          <TableBody>
            {day.meals.map((meal) => (
              <PlannedRow key={meal.id} meal={meal} />
            ))}
          </TableBody>
        </Table>
        {projection && (
          <div>
            <p className="m-0 text-sm font-medium">If the day goes as planned</p>
            <p className="text-muted-foreground m-0 text-sm">
              {amount(projection.totals.energyKcal, "kcal")}, {amount(projection.totals.proteinG, "g")} protein from what is logged and what is still planned
              {projection.incomplete.length > 0 ? "; some items have no figure for some nutrients, so those sums are lower bounds" : ""}.
            </p>
            {projection.lines.length > 0 && (
              <ul className="text-muted-foreground m-0 mt-1 pl-5 text-sm">
                {projection.lines.map((line) => (
                  <li key={line.key}>
                    {GOAL_LABEL[line.key]}: {amount(line.actual, line.unit)} of {amount(line.goal, line.unit)}, {statusText(line)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** The meal plan: meals the assistant put on the calendar ahead of time. Read-only, like every nutrition screen. */
export function FoodPlanPage() {
  const [from, setFrom] = useState<string | undefined>(undefined);
  const view = useQuery({ queryKey: ["nutrition", "plan", from ?? "today"], queryFn: () => api.mealPlan(from ? { from } : {}), placeholderData: keepPreviousData });
  if (view.isPending) return <Loading />;
  if (view.isError) return <LoadError what="your food plan" />;
  const { days, missed, today } = view.data;
  const start = view.data.from;

  return (
    <>
      <h1>Food plan</h1>
      <NutritionNav />
      <p className="hint">
        Meals your assistant planned ahead. A planned meal counts in no total until you tell your assistant you had it; then it is logged like any other meal. All figures are estimates; this is
        information, not dietary or medical advice.
      </p>
      <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Week">
        <Button variant="secondary" onClick={() => setFrom(addDays(start, -7))} disabled={start <= today}>
          Previous week
        </Button>
        <strong aria-live="polite">
          {dateLabel(start, "short")} to {dateLabel(view.data.to, "short")}
        </strong>
        <Button variant="secondary" onClick={() => setFrom(addDays(start, 7))}>
          Next week
        </Button>
      </div>

      <div className="mt-4 flex flex-col gap-4">
        {missed.length > 0 && (
          <Card role="region" aria-label="Not logged">
            <CardHeader>
              <CardTitle>
                <h2 className="m-0 text-lg">Planned but not logged</h2>
              </CardTitle>
              <CardDescription>From the last 7 days. If you had any of these, tell your assistant and it logs them; they are removed a week after their day.</CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableBody>
                  {missed.map((meal) => (
                    <PlannedRow key={meal.id} meal={meal} withDate />
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}

        {days.length === 0 ? (
          <Card>
            <CardContent>
              <p className="m-0">Nothing is planned for these days.</p>
              <p className="text-muted-foreground m-0 mt-2 text-sm">
                Ask your assistant to plan meals, for example “plan my usual porridge for breakfast every day this week”. Nothing can be typed in here by hand: changes are made through your assistant
                (<Link to="/settings/assistant">connect one</Link> if you have not yet).
              </p>
            </CardContent>
          </Card>
        ) : (
          days.map((day) => <PlanDay key={day.date} day={day} today={today} />)
        )}
      </div>
    </>
  );
}
