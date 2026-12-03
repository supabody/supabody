import { ALCOHOL_UNIT_NAMES, type MealType, alcoholDrinks } from "@dynadash/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { dateLabel } from "../format.js";
import { type CalendarDay, type FoodLibrary, type OwnFoodView, type SavedMealView, historyApi } from "../historyApi.js";
import { addDays } from "../hooks.js";
import { NutritionPage } from "./NutritionPage.js";
import { LoadError, Loading } from "./parts.js";
import { mondayOf } from "./plan-parts.js";
import "../plan.css";
import "../history.css";

/**
 * Nutrition history: a month of logged days, a search over past meals and the
 * library, and the saved meals and own foods. Read-only, and worded as a
 * description of the log: no advice and no verdicts.
 */

const DASH = "–";
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MEAL_NAMES: Record<MealType, string> = {
  breakfast: "Breakfast", second_breakfast: "Second breakfast", lunch: "Lunch", afternoon_snack: "Afternoon snack", dinner: "Dinner", supper: "Supper", pre_workout: "Before training",
  post_workout: "After training", snack: "Snack", drink: "Drink", other: "Meal",
};
const short = (date: string) => dateLabel(date, "short");
const amount = (value: number | null | undefined, unit: string, digits = 0) => (value === null || value === undefined ? DASH : `${value.toLocaleString(undefined, { maximumFractionDigits: digits })} ${unit}`);
const count = (value: number, one: string, many: string) => `${value.toLocaleString()} ${value === 1 ? one : many}`;
const monthStart = (date: string) => `${date.slice(0, 8)}01`;
function shiftMonth(date: string, by: number): string {
  const d = new Date(`${monthStart(date)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + by);
  return d.toISOString().slice(0, 10);
}
/** Today on the device's own clock, until the server says what "today" is in the profile's time zone. */
function deviceToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** The Nutrition day view opened on one date, e.g. from the calendar or a search result. */
export function NutritionDayPage() {
  const { date } = useParams({ strict: false });
  const valid = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
  return <NutritionPage key={valid ?? "today"} initialDate={valid} />;
}

/** "2 of 4 goals met", with what could not be judged. Counts only; nothing ranks the day. */
function goalsText(day: CalendarDay, isToday: boolean): string | null {
  if (!day.goals) return null;
  const { set, met, notJudged } = day.goals;
  return `${met} of ${set} ${set === 1 ? "goal" : "goals"} met${isToday ? " so far" : ""}${notJudged > 0 ? `, ${notJudged} not recorded` : ""}`;
}

function DayCell({ day, today, outside }: { day: CalendarDay; today: string; outside: boolean }) {
  const isToday = day.date === today;
  const logged = day.meals > 0 || day.waterMl !== null;
  const goals = goalsText(day, isToday);
  return (
    <section className={`cal-day${isToday ? " today" : ""}${logged ? "" : " blank"}${outside ? " outside" : ""}`} aria-label={dateLabel(day.date)}>
      <div className="cal-date">
        <span className="weekday">{WEEKDAYS[(new Date(`${day.date}T00:00:00Z`).getUTCDay() + 6) % 7]} </span>
        {short(day.date)}
        {isToday && " · today"}
      </div>
      {logged ? (
        <Link to="/nutrition/day/$date" params={{ date: day.date }} className="cal-item hist-day">
          <strong>{day.meals > 0 ? count(day.meals, "meal", "meals") : "Water only"}</strong>
          {day.meals > 0 && (
            <span className="hint">
              {day.energyKcal === null ? "energy not recorded" : `${day.energyIncomplete ? "at least " : ""}${amount(day.energyKcal, "kcal")}`}
            </span>
          )}
          {day.waterMl !== null && <span className="hint">{amount(day.waterMl, "ml")} water</span>}
          {goals && <span className="hint">{goals}</span>}
        </Link>
      ) : (
        day.date <= today && <span className="hint small hist-none">Nothing logged</span>
      )}
    </section>
  );
}

function MonthCalendar() {
  const [anchor, setAnchor] = useState(deviceToday);
  const from = mondayOf(monthStart(anchor));
  const to = addDays(mondayOf(addDays(shiftMonth(anchor, 1), -1)), 6);
  const calendar = useQuery({ queryKey: ["nutrition", "history", "calendar", from, to], queryFn: () => historyApi.calendar(from, to), placeholderData: keepPreviousData });
  const title = new Date(`${monthStart(anchor)}T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

  if (calendar.isPending) return <Loading />;
  if (calendar.isError) return <LoadError what="your logged days" />;
  const { days, today } = calendar.data;
  const month = anchor.slice(0, 7);
  const inMonth = days.filter((day) => day.date.slice(0, 7) === month && day.date <= today);
  const withMeals = inMonth.filter((day) => day.meals > 0);
  const withEnergy = withMeals.filter((day) => day.energyKcal !== null && !day.energyIncomplete);
  const average = withEnergy.length ? Math.round(withEnergy.reduce((sum, day) => sum + day.energyKcal!, 0) / withEnergy.length) : null;
  const isCurrentMonth = month >= today.slice(0, 7);

  return (
    <section aria-label="Logged days">
      <div className="cal-bar">
        <h2 aria-live="polite">{title}</h2>
        <button className="secondary" onClick={() => setAnchor(shiftMonth(anchor, -1))} aria-label="Previous month">
          ‹
        </button>
        <button className="secondary" onClick={() => setAnchor(today)} disabled={month === today.slice(0, 7)}>
          Today
        </button>
        <button className="secondary" onClick={() => setAnchor(shiftMonth(anchor, 1))} aria-label="Next month" disabled={isCurrentMonth}>
          ›
        </button>
      </div>
      <p className="hint">
        {inMonth.length === 0
          ? "This month has not started yet."
          : withMeals.length === 0
            ? `No meals logged in ${title}.`
            : `Meals logged on ${withMeals.length} of ${count(inMonth.length, "day", "days")}${isCurrentMonth ? " so far" : ""}.${
                average === null ? "" : ` Average ${amount(average, "kcal")} over ${count(withEnergy.length, "day", "days")} with a complete energy figure.`
              }`}{" "}
        Days with nothing logged are left out, not counted as zero. Choose a day to open it.
      </p>
      <div className="cal-grid month" data-testid="history-calendar">
        {WEEKDAYS.map((name) => (
          <div key={name} className="cal-head">
            {name}
          </div>
        ))}
        {days.map((day) => (
          <DayCell key={day.date} day={day} today={today} outside={day.date.slice(0, 7) !== month} />
        ))}
      </div>
      <p className="hint small hist-foot">A goal counts as met when a target was reached or a limit was kept. “Not recorded” means the figure was missing that day, which is not the same as none.</p>
    </section>
  );
}

function macroLine(values: { energyKcal: number | null; proteinG: number | null; carbsG: number | null; fatG: number | null }): string {
  const parts = [
    values.energyKcal === null ? "energy not recorded" : amount(values.energyKcal, "kcal"),
    values.proteinG === null ? null : `protein ${amount(values.proteinG, "g", 1)}`,
    values.carbsG === null ? null : `carbohydrate ${amount(values.carbsG, "g", 1)}`,
    values.fatG === null ? null : `fat ${amount(values.fatG, "g", 1)}`,
  ];
  return parts.filter(Boolean).join(", ");
}

function SavedMealCard({ meal, library }: { meal: SavedMealView; library: Pick<FoodLibrary, "alcoholTracking"> }) {
  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profile }).data;
  const alcohol = library.alcoholTracking && meal.perServing.alcoholG ? meal.perServing.alcoholG : null;
  return (
    <li className="hist-saved">
      <strong>{meal.name}</strong>
      {meal.mealType && <span className="hint small"> {MEAL_NAMES[meal.mealType].toLowerCase()}</span>}
      <div className="hint small">
        One serving: {macroLine(meal.perServing)}
        {alcohol !== null && `, alcohol ${amount(alcohol, "g", 1)}${profile ? ` (${alcoholDrinks(alcohol, profile.alcoholUnit)} ${ALCOHOL_UNIT_NAMES[profile.alcoholUnit]})` : ""}`}
        {meal.incomplete.length > 0 && "; some items have no figure, so this is at least"}
      </div>
      {meal.note && <div className="hint small">{meal.note}</div>}
      {meal.itemised ? (
        <details className="hint small">
          <summary>{count(meal.items.length, "item", "items")} and their portions</summary>
          <ul>
            {meal.items.map((item, index) => (
              <li key={index}>
                {item.name}
                {item.quantity !== null && `, ${item.quantity.toLocaleString()} ${item.unit ?? ""}`.trimEnd()}: {amount(item.energyKcal, "kcal")}
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <div className="hint small">Saved as a whole meal, without separate items.</div>
      )}
    </li>
  );
}

function FoodRows({ foods }: { foods: OwnFoodView[] }) {
  return (
    <div className="table-wrap">
      <table className="data">
        <thead>
          <tr>
            <th>Food</th>
            <th className="num">Portion</th>
            <th className="num">Energy</th>
            <th className="num wide-only">Protein</th>
            <th className="num wide-only">Carbohydrate</th>
            <th className="num wide-only">Fat</th>
          </tr>
        </thead>
        <tbody>
          {foods.map((food) => (
            <tr key={food.id}>
              <td>
                {food.name}
                {food.brand && <div className="hint small">{food.brand}</div>}
              </td>
              <td className="num">
                {food.servingQuantity.toLocaleString()} {food.servingUnit}
              </td>
              <td className="num">{amount(food.nutrients.energyKcal, "kcal")}</td>
              <td className="num wide-only">{amount(food.nutrients.proteinG, "g", 1)}</td>
              <td className="num wide-only">{amount(food.nutrients.carbsG, "g", 1)}</td>
              <td className="num wide-only">{amount(food.nutrients.fatG, "g", 1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Library() {
  const library = useQuery({ queryKey: ["nutrition", "history", "library"], queryFn: historyApi.library });
  if (library.isPending) return <Loading />;
  if (library.isError) return <LoadError what="your saved meals and foods" />;
  const { savedMeals, foods } = library.data;
  return (
    <>
      <section className="card" aria-label="Saved meals">
        <h2>Saved meals</h2>
        {savedMeals.length === 0 ? (
          <p className="hint">No saved meals yet. Ask your assistant to save a meal you eat often; it can then log it again by name.</p>
        ) : (
          <>
            <p className="hint">Meals kept to log again. The figures are for one serving. To log one, tell your assistant its name, for example “log my {savedMeals[0]!.name}”.</p>
            <ul className="hist-list">
              {savedMeals.map((meal) => (
                <SavedMealCard key={meal.id} meal={meal} library={library.data} />
              ))}
            </ul>
          </>
        )}
      </section>
      <section className="card" aria-label="Your foods">
        <h2>Your foods</h2>
        {foods.length === 0 ? (
          <p className="hint">No foods of your own yet. Your assistant can keep a home recipe or a product no database has, with the portion its figures are for.</p>
        ) : (
          <>
            <p className="hint">Foods you defined through your assistant. The figures are for the portion shown.</p>
            <FoodRows foods={foods} />
          </>
        )}
      </section>
    </>
  );
}

function SearchResults({ query }: { query: string }) {
  const search = useQuery({ queryKey: ["nutrition", "history", "search", query], queryFn: () => historyApi.search(query), placeholderData: keepPreviousData });
  if (search.isPending) return <p className="hint">Searching…</p>;
  if (search.isError) return <LoadError what="the search results" />;
  const { meals, variations, savedMeals, foods, truncated, today } = search.data;
  const nothing = meals.length === 0 && savedMeals.length === 0 && foods.length === 0;
  return (
    <>
      <p role="status">
        {nothing
          ? `Nothing matches “${search.data.query}” in the last 12 months. A search looks for the words as written: try fewer or other words.`
          : `${count(meals.length, "logged meal matches", "logged meals match")} “${search.data.query}”${truncated ? " (the newest are shown)" : ""}, with ${count(savedMeals.length, "saved meal", "saved meals")} and ${count(foods.length, "food", "foods")} of your own.`}
      </p>
      {variations.some((variation) => variation.count > 1) && (
        <>
          <h3>Logged more than once</h3>
          <ul className="hist-list">
            {variations
              .filter((variation) => variation.count > 1)
              .map((variation) => (
                <li key={variation.label}>
                  {variation.label}: {variation.count} times, last on {short(variation.lastDate)}
                  {variation.typicalEnergyKcal !== null && `, typically ${amount(variation.typicalEnergyKcal, "kcal")}`}
                </li>
              ))}
          </ul>
        </>
      )}
      {meals.length > 0 && (
        <>
          <h3>Logged meals, newest first</h3>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>Meal</th>
                  <th className="num">Energy</th>
                  <th className="num wide-only">Protein</th>
                </tr>
              </thead>
              <tbody>
                {meals.map((meal) => (
                  <tr key={meal.id}>
                    <td className="nowrap">
                      <Link to="/nutrition/day/$date" params={{ date: meal.date }}>
                        {meal.date === today ? "Today" : short(meal.date)}
                      </Link>
                      <div className="hint small">{meal.localTime}</div>
                    </td>
                    <td>
                      {meal.label ?? MEAL_NAMES[meal.mealType]}
                      <div className="hint small">
                        {[meal.label && meal.mealType !== "other" ? MEAL_NAMES[meal.mealType].toLowerCase() : null, meal.matchedItems.length ? `contains ${meal.matchedItems.join(", ")}` : null].filter(Boolean).join(" · ")}
                      </div>
                    </td>
                    <td className="num">{amount(meal.energyKcal, "kcal")}</td>
                    <td className="num wide-only">{amount(meal.proteinG, "g", 1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {savedMeals.length > 0 && (
        <>
          <h3>Saved meals</h3>
          <ul className="hist-list">
            {savedMeals.map((meal) => (
              <SavedMealCard key={meal.id} meal={meal} library={{ alcoholTracking: true }} />
            ))}
          </ul>
        </>
      )}
      {foods.length > 0 && (
        <>
          <h3>Your foods</h3>
          <FoodRows foods={foods} />
        </>
      )}
    </>
  );
}

export function NutritionHistoryPage() {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  // Search a moment after typing stops, so each letter does not start a request.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const typed = text.trim();

  return (
    <>
      <p className="crumb">
        <Link to="/nutrition">Back to the day view</Link>
      </p>
      <h1>History</h1>
      <p className="hint">
        What was logged, day by day, and what is kept to log again. Nothing can be typed in here by hand: to add, correct or remove a meal, a saved meal or a food, ask your assistant. All figures are estimates; this is information, not dietary or
        medical advice.
      </p>

      <section className="card" aria-label="Search">
        <div className="hist-search">
          <label>
            Search meals, saved meals and foods
            <input type="search" value={text} onChange={(event) => setText(event.target.value)} maxLength={100} placeholder="For example: porridge" autoComplete="off" spellCheck={false} />
          </label>
          {typed.length > 0 && (
            <button className="secondary" onClick={() => setText("")}>
              Clear
            </button>
          )}
        </div>
        {typed.length === 1 && <p className="hint">Type at least two letters to search.</p>}
        {typed.length >= 2 && query.length >= 2 && <SearchResults query={query} />}
        {typed.length === 0 && <p className="hint small">Looks in the titles, notes and items of meals from the last 12 months, and in the names of saved meals and your own foods.</p>}
      </section>

      <MonthCalendar />
      <Library />
    </>
  );
}
