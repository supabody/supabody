import {
  ALCOHOL_UNIT_NAMES, DAILY_GOALS, type GoalLine, HEADLINE_NUTRIENTS, type HeadlineNutrient, type MealNutrientSource, NUTRIENT_SOURCE_LABELS, type NutrientSource, alcoholDrinks,
} from "@supabody/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../api.js";
import { SERIES, Stat, TrendChart } from "../charts.js";
import { clockTime, dateLabel } from "../format.js";
import { addDays } from "../hooks.js";
import type { AlcoholSetting, Meal, MealItem, NutritionDay, NutritionGoals, WeightProgress } from "../nutritionApi.js";
import { NutritionTrends } from "./NutritionTrends.js";
import { SubNav } from "../components/AppShell.js";
import { LoadError, Loading } from "./parts.js";

const DASH = "–";
const day = (date: string | number) => dateLabel(String(date), "short");
const amount = (value: number | null | undefined, unit: string, digits = 0) =>
  value === null || value === undefined ? DASH : `${value.toLocaleString(undefined, { maximumFractionDigits: digits })} ${unit}`;
export const MEAL_NAMES: Record<Meal["mealType"], string> = {
  breakfast: "Breakfast", second_breakfast: "Second breakfast", lunch: "Lunch", afternoon_snack: "Afternoon snack", dinner: "Dinner", supper: "Supper", pre_workout: "Before training",
  post_workout: "After training", snack: "Snack", drink: "Drink", other: "Meal",
};
const MACROS = ["proteinG", "carbsG", "fatG"] as const;
const DETAIL = HEADLINE_NUTRIENTS.filter((nutrient) => nutrient.key !== "energyKcal" && !MACROS.includes(nutrient.key as (typeof MACROS)[number]));
const SOURCES = { open_food_facts: "Open Food Facts", usda: "USDA", user_food: "your own food" } as const;
const GOAL_LABEL = Object.fromEntries(DAILY_GOALS.map((goal) => [goal.key, goal.label])) as Record<GoalLine["key"], string>;
const listed = (parts: string[]) => (parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

/** Where an item's figures came from, in a few words: "figures from Open Food Facts and estimate". */
function itemSources(item: MealItem): string | null {
  const sources = [...new Set(Object.values(item.nutrientSources ?? {}))] as NutrientSource[];
  if (sources.length) return `figures from ${listed(sources.map((source) => NUTRIENT_SOURCE_LABELS[source]))}`;
  // Items stored before sources were kept only say which database they came from.
  return item.foodSource ? `figures from ${SOURCES[item.foodSource]}` : null;
}

const sourceText = (source: MealNutrientSource): string =>
  typeof source === "string" ? NUTRIENT_SOURCE_LABELS[source] : source.mixed.map((part) => `${part.share}% ${NUTRIENT_SOURCE_LABELS[part.source]}`).join(", ");

/** One line when every figure of the meal has the same source; otherwise the sources per nutrient, folded away. */
function MealSources({ meal }: { meal: Meal }) {
  const entries = HEADLINE_NUTRIENTS.flatMap((nutrient) => (meal.sources[nutrient.key] ? [{ label: nutrient.label, text: sourceText(meal.sources[nutrient.key]!) }] : []));
  if (entries.length === 0) return null;
  const texts = new Set(entries.map((entry) => entry.text));
  if (texts.size === 1) return <p className="hint small">Where the figures come from: {entries[0]!.text}.</p>;
  return (
    <details className="hint small">
      <summary>Where the figures come from</summary>
      <ul>
        {entries.map((entry) => (
          <li key={entry.label}>
            {entry.label}: {entry.text}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function statusText(line: GoalLine): string {
  const unit = line.unit;
  switch (line.status) {
    case "reached":
      return "reached";
    case "to_go":
      return `${amount(line.remaining, unit, 1)} to go`;
    case "under":
      return line.kind === "budget" ? `${amount(line.remaining, unit)} left` : "within the limit";
    case "near":
      return line.kind === "budget" ? `${amount(line.remaining, unit)} left, close to the budget` : "close to the limit";
    case "over":
      return `${amount(line.over, unit, 1)} over`;
    case "not_recorded":
      return "not recorded";
    case "unknown":
      return "cannot tell: some items have no figure";
  }
}

/** The day against every goal that is set: targets to reach, limits to stay under, and weight against the target weight. */
function GoalProgress({ lines, weight, alcohol }: { lines: GoalLine[]; weight: WeightProgress | null; alcohol: AlcoholSetting }) {
  if (lines.length === 0 && !weight) return null;
  const groups = [
    { title: "Targets to reach", rows: lines.filter((line) => line.kind !== "limit"), word: "target" },
    { title: "Limits to stay under", rows: lines.filter((line) => line.kind === "limit"), word: "limit" },
  ];
  return (
    <section className="card" aria-label="Goals for this day">
      <h2>Goals for this day</h2>
      {groups.map(
        (group) =>
          group.rows.length > 0 && (
            <div className="table-wrap" key={group.title}>
              <table className="data">
                <caption className="hint small">{group.title}</caption>
                <tbody>
                  {group.rows.map((line) => (
                    <tr key={line.key}>
                      <td>
                        {GOAL_LABEL[line.key]}
                        {/* Goal and verdict under the name, so the row fits a phone without scrolling sideways. */}
                        <div className="hint small">
                          {group.word} {amount(line.goal, line.unit)}: {statusText(line)}
                          {line.counted ? `, after ${amount(line.counted, "kcal")} counted from exercise` : ""}
                        </div>
                      </td>
                      <td className="num">
                        {amount(line.actual, line.unit, 1)}
                        {line.key === "alcoholG" && line.actual ? ` (${alcoholDrinks(line.actual, alcohol.unit)} ${ALCOHOL_UNIT_NAMES[alcohol.unit]})` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ),
      )}
      {weight && (
        <p>
          Weight: {weight.latestKg === null ? "none recorded" : `${amount(weight.latestKg, "kg", 1)} on ${day(weight.measuredOn!)}`}
          {weight.targetKg !== null && `, target ${amount(weight.targetKg, "kg", 1)}`}
          {weight.differenceKg !== null && weight.differenceKg !== 0 && ` (${amount(Math.abs(weight.differenceKg), "kg", 1)} ${weight.differenceKg < 0 ? "above" : "below"} it)`}.
        </p>
      )}
      <p className="hint small">Goals are your own choices, set through your assistant. A limit is a ceiling, not an amount to use up.</p>
    </section>
  );
}

/** "1,850 kcal" with what it is measured against, and a warning when the sum is known to undercount. */
function DayStat({ label, value, unit, target, incomplete }: { label: string; value: number | null | undefined; unit: string; target: number | null | undefined; incomplete: boolean }) {
  const notes = [target ? `target ${target.toLocaleString()} ${unit}` : null, incomplete ? "some items have no figure" : null].filter(Boolean);
  return <Stat label={label} value={amount(value, unit)} note={notes.join("; ") || undefined} />;
}

function MealCard({ meal }: { meal: Meal }) {
  const title = meal.name ?? MEAL_NAMES[meal.mealType];
  return (
    <section className="card" aria-label={title}>
      <h2>
        {title} <span className="hint small">{clockTime(meal.at, meal.utcOffsetSeconds)}{meal.name && meal.mealType !== "other" ? `, ${MEAL_NAMES[meal.mealType].toLowerCase()}` : ""}</span>
      </h2>
      {meal.note && <p className="hint">{meal.note}</p>}
      {!meal.itemised && <p className="hint small">Logged as a whole meal, without separate items.</p>}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>{meal.itemised ? "Item" : ""}</th>
              <th className="num">Energy</th>
              <th className="num">Protein</th>
              <th className="num wide-only">Carbohydrate</th>
              <th className="num wide-only">Fat</th>
            </tr>
          </thead>
          <tbody>
            {meal.itemised &&
              meal.items.map((item) => (
                <tr key={item.id}>
                  <td>
                    {item.name}
                    {(item.quantity !== null || itemSources(item)) && (
                      <div className="hint small">{[item.quantity !== null ? `${item.quantity.toLocaleString()} ${item.unit ?? ""}`.trim() : null, itemSources(item)].filter(Boolean).join(", ")}</div>
                    )}
                  </td>
                  <td className="num">{amount(item.nutrients.energyKcal, "kcal")}</td>
                  <td className="num">{amount(item.nutrients.proteinG, "g")}</td>
                  <td className="num wide-only">{amount(item.nutrients.carbsG, "g")}</td>
                  <td className="num wide-only">{amount(item.nutrients.fatG, "g")}</td>
                </tr>
              ))}
            <tr>
              <td>
                <strong>Total</strong>
              </td>
              <td className="num">
                <strong>{amount(meal.totals.energyKcal, "kcal")}</strong>
              </td>
              <td className="num">{amount(meal.totals.proteinG, "g")}</td>
              <td className="num wide-only">{amount(meal.totals.carbsG, "g")}</td>
              <td className="num wide-only">{amount(meal.totals.fatG, "g")}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <MealSources meal={meal} />
    </section>
  );
}

function OtherTotals({ totals, alcohol }: { totals: NutritionDay; alcohol: AlcoholSetting }) {
  const rows = DETAIL.filter((nutrient) => totals.totals[nutrient.key] !== null);
  if (rows.length === 0) return null;
  return (
    <section className="card">
      <h2>More from this day</h2>
      <div className="table-wrap">
        <table className="data">
          <tbody>
            {rows.map((nutrient) => (
              <tr key={nutrient.key}>
                <td>{nutrient.label}</td>
                <td className="num">
                  {amount(totals.totals[nutrient.key], nutrient.unit, 1)}
                  {nutrient.key === "alcoholG" && totals.totals.alcoholG ? ` (${alcoholDrinks(totals.totals.alcoholG, alcohol.unit)} ${ALCOHOL_UNIT_NAMES[alcohol.unit]})` : ""}
                </td>
                <td className="hint small">{totals.incomplete.includes(nutrient.key) ? "at least: some items have no figure" : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint small">Only what was recorded is shown. A nutrient that is not listed was not recorded, which is not the same as none.</p>
    </section>
  );
}

function Trends({ days, goals }: { days: NutritionDay[]; goals: NutritionGoals | null }) {
  const withMeals = days.filter((entry) => entry.meals > 0 && entry.totals.energyKcal !== null);
  const withWater = days.filter((entry) => entry.waterMl !== null);
  if (withMeals.length === 0 && withWater.length === 0) return null;
  const hasTarget = withMeals.some((entry) => entry.goals?.energyKcal);
  const average = withMeals.length ? withMeals.reduce((sum, entry) => sum + entry.totals.energyKcal!, 0) / withMeals.length : null;
  return (
    <>
      <h2>Last 4 weeks</h2>
      <p className="hint">Days with nothing logged are left out, not counted as zero.</p>
      {withMeals.length > 0 && (
        <section className="card">
          <TrendChart
            title="Energy"
            subtitle="kilocalories per day"
            data={withMeals.map((entry) => ({ date: entry.date, energy: entry.totals.energyKcal, target: entry.goals?.energyKcal ?? null }))}
            xKey="date"
            xFormat={day}
            series={[{ key: "energy", label: "Energy", color: SERIES[0], unit: "kcal" }, ...(hasTarget ? [{ key: "target", label: "Target", color: SERIES[1], unit: "kcal" }] : [])]}
            height={200}
            fromZero
          >
            <p className="hint small">
              Average {amount(average, "kcal")} over {withMeals.length} {withMeals.length === 1 ? "day" : "days"} with meals.
            </p>
          </TrendChart>
          <TrendChart
            title="Protein, carbohydrate and fat"
            subtitle="grams per day"
            data={withMeals.map((entry) => ({ date: entry.date, protein: entry.totals.proteinG, carbs: entry.totals.carbsG, fat: entry.totals.fatG }))}
            xKey="date"
            xFormat={day}
            series={[
              { key: "protein", label: "Protein", color: SERIES[0], unit: "g" },
              { key: "carbs", label: "Carbohydrate", color: SERIES[1], unit: "g" },
              { key: "fat", label: "Fat", color: SERIES[2], unit: "g" },
            ]}
            height={200}
            fromZero
          />
        </section>
      )}
      {withWater.length > 0 && (
        <section className="card">
          <TrendChart
            title="Water"
            subtitle={`millilitres per day${goals?.waterMl ? `, target ${goals.waterMl.toLocaleString()} ml` : ""}`}
            data={withWater.map((entry) => ({ date: entry.date, water: entry.waterMl }))}
            xKey="date"
            xFormat={day}
            series={[{ key: "water", label: "Water", color: SERIES[0], unit: "ml", as: "bar" }]}
            height={180}
          />
        </section>
      )}
    </>
  );
}

export function NutritionPage({ initialDate }: { initialDate?: string | undefined } = {}) {
  const [date, setDate] = useState<string | undefined>(initialDate);
  const view = useQuery({ queryKey: ["nutrition", "day", date ?? "today"], queryFn: () => api.nutritionDay(date), placeholderData: keepPreviousData });
  const trend = useQuery({ queryKey: ["nutrition", "days"], queryFn: () => api.nutritionDays() });

  if (view.isPending || trend.isPending) return <Loading />;
  if (view.isError || trend.isError) return <LoadError what="your nutrition data" />;
  const { meals, water, goals, today, latestEntryDate, progress, weight, alcohol } = view.data;
  const shown = view.data.date;
  const totals = view.data.day;

  if (latestEntryDate === null && goals === null) {
    return (
      <>
        {/* The tabs stay: a meal plan can exist before anything is logged. */}
        <NutritionNav />
        <section className="card empty">
          <h2>No nutrition data yet</h2>
          <p>Meals, water and daily targets show up here once your AI assistant logs them. Tell it what you ate, for example “I had porridge with milk and a banana for breakfast”, or send it a photo of a label.</p>
          <ul>
            <li>
              <Link to="/settings/assistant">Connect your AI assistant</Link> if you have not yet.
            </li>
            <li>
              Switch on “Nutrition” under <Link to="/settings/privacy">Privacy and data</Link>, so Supabody is allowed to store it.
            </li>
          </ul>
          <p className="hint">Nothing can be typed in here by hand: changes are made through your assistant, so there is one record of who changed what.</p>
        </section>
      </>
    );
  }

  const incomplete = (key: HeadlineNutrient) => totals?.incomplete.includes(key) ?? false;
  const waterTotal = totals?.waterMl ?? null;
  return (
    <>
      <h1>Nutrition</h1>
      <NutritionNav />
      <p className="hint">What your assistant logged for you. All figures are estimates; this is information, not dietary or medical advice.</p>

      <div className="row" role="group" aria-label="Day">
        <button className="secondary" onClick={() => setDate(addDays(shown, -1))}>
          Previous day
        </button>
        <strong aria-live="polite">{shown === today ? `Today, ${dateLabel(shown)}` : dateLabel(shown)}</strong>
        <button className="secondary" onClick={() => setDate(addDays(shown, 1))} disabled={shown >= today}>
          Next day
        </button>
        {latestEntryDate && latestEntryDate !== shown && !totals && (
          <button className="link" onClick={() => setDate(latestEntryDate)}>
            Go to the latest entry ({day(latestEntryDate)})
          </button>
        )}
      </div>

      <section className="stats" aria-label="Day totals">
        <DayStat label="Energy" value={totals?.totals.energyKcal} unit="kcal" target={goals?.energyKcal} incomplete={incomplete("energyKcal")} />
        <DayStat label="Protein" value={totals?.totals.proteinG} unit="g" target={goals?.proteinG} incomplete={incomplete("proteinG")} />
        <DayStat label="Carbohydrate" value={totals?.totals.carbsG} unit="g" target={goals?.carbsG} incomplete={incomplete("carbsG")} />
        <DayStat label="Fat" value={totals?.totals.fatG} unit="g" target={goals?.fatG} incomplete={incomplete("fatG")} />
        <DayStat label="Water" value={waterTotal} unit="ml" target={goals?.waterMl} incomplete={false} />
      </section>

      {meals.length === 0 && water.length === 0 ? (
        <section className="card">
          <p className="hint">Nothing logged on this day. Tell your assistant what you ate or drank and it appears here.</p>
        </section>
      ) : (
        <>
          {meals.map((meal) => (
            <MealCard key={meal.id} meal={meal} />
          ))}
          {water.length > 0 && (
            <section className="card">
              <h2>Water</h2>
              <p>
                {amount(waterTotal, "ml")} in {water.length} {water.length === 1 ? "entry" : "entries"}: {water.map((entry) => `${clockTime(entry.at, entry.utcOffsetSeconds)} ${entry.volumeMl.toLocaleString()} ml`).join(", ")}.
              </p>
            </section>
          )}
          {totals && <OtherTotals totals={totals} alcohol={alcohol} />}
        </>
      )}
      <GoalProgress lines={progress} weight={weight} alcohol={alcohol} />

      <Trends days={trend.data.days} goals={goals} />
      <NutritionTrends />
      <p className="hint small">Product figures marked “Open Food Facts” come from openfoodfacts.org and are available under the Open Database License.</p>
    </>
  );
}

/** Day view and history are one section of the app: a tab row joins them. */
export function NutritionNav() {
  return (
    <SubNav
      label="Nutrition"
      items={[
        { to: "/nutrition", label: "By day" },
        { to: "/nutrition/history", label: "History" },
        { to: "/nutrition/plan", label: "Food plan" },
      ]}
    />
  );
}
