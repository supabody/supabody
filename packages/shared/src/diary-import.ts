import {
  type CsvDelimiter, type CsvTable, type DateOrder, type EnergyUnit, type HeaderName, type HeaderUnit, detectDateOrder, detectEnergyUnit, isEmptyCell, kcalFrom, parseCsv, readAmount, readDate,
  readHeader, readNumber, readTime,
} from "./diary-csv.js";
import { type ImportApp, IMPORT_APP_NAMES } from "./nutrition-rules.js";
import { HEADLINE_KEYS, HEADLINE_NUTRIENTS, type HeadlineNutrient, MEAL_TYPES, type MealType, OTHER_NUTRIENTS, type OtherNutrientCode } from "./nutrition.js";

/**
 * Understanding another app's food diary export: which app wrote the file, which column
 * holds what, and the meals it describes, ready for the import_meals tool. Pure: the same
 * code reads a file on the server, in a chat widget and in the web app.
 *
 * The steps: parseCsv (diary-csv.ts) reads the table; proposeMapping matches columns to
 * fields; readDiaryCsv turns rows into meals and says what it could not use.
 */

// ---------- what one import carries ----------

/** The most one item or one meal can hold; the same ceilings every meal write uses. They catch unit slips, not unusual meals. */
export const IMPORT_NUTRIENT_LIMITS: Record<HeadlineNutrient, number> = {
  energyKcal: 20_000, proteinG: 5000, carbsG: 5000, fatG: 5000, fibreG: 5000, sugarG: 5000, addedSugarG: 5000, saturatedFatG: 5000, transFatG: 5000, sodiumMg: 20_000, caffeineMg: 5000, alcoholG: 500,
};
export const IMPORT_MAX_ITEMS = 30;
export const IMPORT_MAX_NAME = 160;
export const IMPORT_MAX_MEAL_NAME = 120;
export const IMPORT_MAX_NOTE = 500;
/** How many meals one import_meals call takes. */
export const IMPORT_MEALS_PER_CALL = 100;
/** How far back an imported meal may lie, and how far ahead (a file from a zone ahead of the user's). */
export const IMPORT_MAX_YEARS_BACK = 20;
export const IMPORT_MAX_DAYS_AHEAD = 2;

/**
 * One food line of an imported meal, and one imported meal. These are the plain shapes;
 * the Zod schemas the import tools take them with are in diary-import-schema.ts, which
 * checks that the two stay the same. They are apart so that this file needs no Zod and a
 * widget can run it in a browser.
 */
export interface ImportItem extends Partial<Record<HeadlineNutrient, number | null | undefined>> {
  /** The line of the source file this item came from. */
  line?: number | undefined;
  /** The food, as the source names it. */
  name: string;
  quantity?: number | null | undefined;
  unit?: string | null | undefined;
  /** Other nutrients by Dynadash's codes, in that code's unit. */
  otherNutrients?: Record<string, number> | undefined;
  /** Only for a Dynadash export: where each figure came from. */
  sources?: Record<string, string> | undefined;
}

export interface ImportMeal {
  /** The line of the source file the meal starts on (1 = first line). */
  line: number;
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
  /** Local time of day, HH:MM. Absent when the source has none. */
  time?: string | undefined;
  utcOffsetMinutes?: number | undefined;
  timeZone?: string | undefined;
  mealType?: string | undefined;
  name?: string | undefined;
  note?: string | undefined;
  /** True when the source gives figures for the whole meal and not per food. */
  totalsOnly?: boolean | undefined;
  /** Only for a Dynadash export: the meal's id in that export. */
  sourceMealId?: string | undefined;
  items: ImportItem[];
}

const isMealType = (value: string): value is MealType => (MEAL_TYPES as readonly string[]).includes(value);

/** Text a database cannot hold or that is only padding. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed here
const tidy = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();

/**
 * Checks one meal on its own. Returns what is wrong and what to send instead, or null.
 *
 * An imported meal is held to less than one the assistant logs: other apps export what
 * they have, so an item may lack protein, a meal may have fibre on some lines only, and
 * sugar may come without added sugar. Such figures stay missing (totals then say
 * "incomplete") instead of the row being refused or a zero being invented. What is
 * still refused is what cannot be true: a date that does not exist or lies outside the
 * window, a negative or absurd figure, added sugar above sugar.
 */
export function checkImportMeal(meal: ImportMeal, today: string): string | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(meal.date);
  const probe = date ? new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]))) : null;
  if (!probe || Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== meal.date) return `date "${meal.date}" is not a calendar date. Use YYYY-MM-DD.`;
  const day = 86_400_000;
  const now = Date.parse(`${today}T00:00:00Z`);
  if (probe.getTime() > now + IMPORT_MAX_DAYS_AHEAD * day) return `date ${meal.date} is in the future (today is ${today}). Check the order of day and month, and the year.`;
  if (probe.getTime() < now - IMPORT_MAX_YEARS_BACK * 365.25 * day) return `date ${meal.date} is more than ${IMPORT_MAX_YEARS_BACK} years back. Check the year.`;
  if (meal.time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(meal.time)) return `time "${meal.time}" is not a time of day. Use 24-hour HH:MM, or leave it out.`;
  if (meal.utcOffsetMinutes !== undefined && Math.abs(meal.utcOffsetMinutes) > 14 * 60) return `utcOffsetMinutes ${meal.utcOffsetMinutes} is not a real UTC offset.`;
  if (meal.timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: meal.timeZone });
    } catch {
      return `timeZone "${meal.timeZone}" is not a known time zone. Use a name like Europe/Berlin, or leave it out to use the user's zone.`;
    }
  }
  if (meal.mealType !== undefined && !isMealType(meal.mealType)) return `mealType "${meal.mealType}" is not one of ${MEAL_TYPES.join(", ")}. Leave it out when the source does not say.`;
  if (meal.name !== undefined && (tidy(meal.name) === "" || meal.name.length > IMPORT_MAX_MEAL_NAME)) return `name must be 1 to ${IMPORT_MAX_MEAL_NAME} characters. Shorten it or leave it out.`;
  if (meal.note !== undefined && meal.note.length > IMPORT_MAX_NOTE) return `note is longer than ${IMPORT_MAX_NOTE} characters. Shorten it.`;
  if (meal.sourceMealId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(meal.sourceMealId)) return "sourceMealId is not an id from a Dynadash export. Leave it out.";
  if (meal.items.length === 0) return "the meal has no items. Give at least one item with a name.";
  if (meal.items.length > IMPORT_MAX_ITEMS) return `the meal has ${meal.items.length} items; one meal holds at most ${IMPORT_MAX_ITEMS}. Split it into several meals.`;
  if (meal.totalsOnly && meal.items.length !== 1) return "a totalsOnly meal has exactly one item holding the meal's figures.";
  const sums = new Map<HeadlineNutrient, number>();
  for (const [index, item] of meal.items.entries()) {
    const where = meal.items.length > 1 ? `item ${index + 1} ("${item.name.slice(0, 40)}")` : `"${item.name.slice(0, 40)}"`;
    if (tidy(item.name) === "" || item.name.length > IMPORT_MAX_NAME) return `item ${index + 1} needs a name of 1 to ${IMPORT_MAX_NAME} characters.`;
    if (item.quantity != null && (!Number.isFinite(item.quantity) || item.quantity <= 0 || item.quantity > 100_000)) return `${where} has quantity ${item.quantity}; leave it out when the source has no usable amount.`;
    if (item.unit != null && item.unit.length > 24) return `${where} has a unit longer than 24 characters. Shorten it or leave it out.`;
    for (const { key, unit } of HEADLINE_NUTRIENTS) {
      const value = item[key];
      if (value == null) continue;
      if (!Number.isFinite(value) || value < 0 || value > IMPORT_NUTRIENT_LIMITS[key]) return `${where} has ${key} ${value}; it must be between 0 and ${IMPORT_NUTRIENT_LIMITS[key]} ${unit}. Check the column's unit, or leave the figure out.`;
      sums.set(key, (sums.get(key) ?? 0) + value);
    }
    if (item.sugarG != null && item.addedSugarG != null && item.addedSugarG > item.sugarG + 0.05) {
      return `${where} has addedSugarG ${item.addedSugarG} above sugarG ${item.sugarG}. Added sugar is part of sugar; the two columns may be swapped. Correct them or leave addedSugarG out.`;
    }
    for (const [code, amount] of Object.entries(item.otherNutrients ?? {})) {
      if (!OTHER_CODES.has(code)) return `${where} has an unknown nutrient code "${code}" in otherNutrients. Leave it out.`;
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) return `${where} has ${code} ${amount}; it must be between 0 and 1000000. Check the unit, or leave it out.`;
    }
  }
  for (const [key, sum] of sums) if (sum > IMPORT_NUTRIENT_LIMITS[key]) return `the meal comes to ${key} ${Number(sum.toFixed(1))}, above the most one meal can hold (${IMPORT_NUTRIENT_LIMITS[key]}). Check the column's unit.`;
  return null;
}

const OTHER_CODES: ReadonlySet<string> = new Set(OTHER_NUTRIENTS.map((nutrient) => nutrient.code));

/**
 * What makes two imported meals "the same meal": the day and time as written in the
 * source, the meal type and title, and each item's name, amount and energy. The server
 * hashes this into the key that makes re-sending a file safe.
 *
 * It holds local wall-clock values only, never an instant, so the user changing their
 * time zone between two sends does not turn every meal into a new one. The other
 * nutrients are left out so that a second send with more columns mapped is recognised as
 * the same meals (and skipped) rather than written again; to add columns to meals already
 * imported, undo the import and run it again.
 */
export function importFingerprint(meal: ImportMeal): string {
  const text = (value: string | null | undefined) => (value == null ? null : tidy(value).toLowerCase().replace(/\s+/g, " "));
  const number = (value: number | null | undefined) => (value == null ? null : Number(value.toFixed(1)));
  return JSON.stringify([
    meal.date, meal.time ?? null, meal.time === undefined ? null : (meal.utcOffsetMinutes ?? null), meal.mealType ?? "other", text(meal.name), meal.totalsOnly ?? false,
    meal.items.map((item) => [text(item.name), number(item.quantity), text(item.unit), number(item.energyKcal)]),
  ]);
}

/**
 * Splits meals into calls of at most `size`, in order. Meals of one date stay in one call
 * where they fit: the server tells two identical meals in one call apart, but across two
 * calls the second would look like a repeat of the first. `splitDates` lists dates that
 * were too long to keep together.
 */
export function chunkImportMeals(meals: ImportMeal[], size = IMPORT_MEALS_PER_CALL): { chunks: ImportMeal[][]; splitDates: string[] } {
  const chunks: ImportMeal[][] = [];
  const splitDates: string[] = [];
  let open: ImportMeal[] = [];
  for (let start = 0; start < meals.length; ) {
    let end = start + 1;
    while (end < meals.length && meals[end]!.date === meals[start]!.date) end++;
    const day = meals.slice(start, end);
    if (open.length + day.length > size && open.length) {
      chunks.push(open);
      open = [];
    }
    if (day.length > size) {
      splitDates.push(day[0]!.date);
      for (let at = 0; at < day.length; at += size) chunks.push(day.slice(at, at + size));
    } else open.push(...day);
    start = end;
  }
  if (open.length) chunks.push(open);
  return { chunks, splitDates };
}

// ---------- columns ----------

export const DIARY_BASE_FIELDS = ["date", "time", "mealType", "mealName", "name", "quantity", "unit", "note", "deleted", "totalsOnly", "mealId", "timeZone", "utcOffsetSeconds"] as const;
export type DiaryBaseField = (typeof DIARY_BASE_FIELDS)[number];
/** Everything a column can be mapped to: a base field, a headline nutrient, or another nutrient's code. */
export type DiaryField = DiaryBaseField | HeadlineNutrient | OtherNutrientCode;
/** Field to column position (0 = first column). */
export type DiaryMapping = Partial<Record<DiaryField, number>>;

export const DIARY_FIELD_LABELS: Record<DiaryBaseField, string> = {
  date: "Date", time: "Time of day", mealType: "Meal (breakfast, lunch ...)", mealName: "Meal title", name: "Food name", quantity: "Amount", unit: "Unit of the amount", note: "Note",
  deleted: "Deleted marker", totalsOnly: "Totals-only marker", mealId: "Meal id (Dynadash export)", timeZone: "Time zone", utcOffsetSeconds: "UTC offset in seconds",
};
export const DIARY_FIELDS: readonly DiaryField[] = [...DIARY_BASE_FIELDS, ...HEADLINE_KEYS, ...OTHER_NUTRIENTS.map((nutrient) => nutrient.code)];
const isDiaryField = (value: string): value is DiaryField => (DIARY_FIELDS as readonly string[]).includes(value);

/**
 * Header names (as readHeader keys them: lower case, no accents, no unit) per field, most
 * telling first. Compared whole, never as a part: "sugar_alcohols" is not sugar and not
 * alcohol, "saturated_fat" is not fat, "net_carbs" is not carbohydrate.
 */
const ALIASES: Record<DiaryField, string[]> = {
  date: ["date", "day", "local_date", "logged_at", "datum", "tag", "fecha", "data", "jour", "datetime", "date_time", "timestamp", "eaten_at"],
  time: ["time", "local_time", "uhrzeit", "zeit", "hora", "heure", "ora"],
  mealType: ["meal_type", "meal", "group", "mahlzeit", "comida", "repas", "pasto", "maaltijd", "type"],
  mealName: ["meal_name", "meal_title"],
  name: ["food_name", "item_name", "food", "name", "item", "food_item", "description", "product", "lebensmittel", "alimento", "aliment", "produkt"],
  quantity: ["quantity", "amount", "qty", "serving_qty", "servings", "number_of_servings", "serving_size", "menge", "cantidad", "quantite", "portion"],
  unit: ["unit", "units", "serving_unit", "einheit", "unidad", "unite"],
  note: ["note", "notes", "comment", "comments", "kommentar", "notiz", "nota"],
  deleted: ["deleted"],
  totalsOnly: ["totals_only"],
  mealId: ["meal_id"],
  timeZone: ["time_zone", "timezone"],
  utcOffsetSeconds: ["utc_offset_seconds"],
  energyKcal: ["energy", "calories", "kcal", "cals", "calorie", "energy_kcal", "kalorien", "brennwert", "energie", "calorias", "energia", "kj"],
  proteinG: ["protein", "proteins", "eiweiss", "proteine", "proteina", "proteinas", "proteines"],
  carbsG: ["carbs", "carbohydrates", "carbohydrate", "total_carbs", "total_carbohydrate", "total_carbohydrates", "kohlenhydrate", "carbohidratos", "hidratos_de_carbono", "glucides", "carboidrati"],
  fatG: ["fat", "fats", "total_fat", "fett", "grasa", "grasas", "lipides", "grassi", "lipids"],
  fibreG: ["fibre", "fiber", "dietary_fiber", "dietary_fibre", "total_fiber", "total_fibre", "ballaststoffe", "fibra", "fibres"],
  sugarG: ["sugar", "sugars", "total_sugar", "total_sugars", "zucker", "azucar", "azucares", "sucres", "zuccheri", "suikers"],
  addedSugarG: ["added_sugar", "added_sugars", "sugar_added", "sugars_added", "free_sugars", "zugesetzter_zucker", "azucares_anadidos", "sucres_ajoutes", "zuccheri_aggiunti", "toegevoegde_suikers"],
  saturatedFatG: ["saturated_fat", "saturated", "saturated_fats", "saturates", "sat_fat", "gesattigte_fettsauren", "grasas_saturadas", "acides_gras_satures", "grassi_saturi"],
  transFatG: ["trans_fat", "trans_fats", "trans", "trans_fatty_acids", "transfette", "transfettsauren", "grasas_trans", "acides_gras_trans"],
  sodiumMg: ["sodium", "natrium", "sodio"],
  caffeineMg: ["caffeine", "koffein", "cafeina", "caffeina", "cafeine"],
  alcoholG: ["alcohol", "ethanol", "alcohol_ethyl", "alkohol"],
  monounsaturated_fat: ["monounsaturated_fat", "monounsaturated", "monounsaturated_fats"],
  polyunsaturated_fat: ["polyunsaturated_fat", "polyunsaturated", "polyunsaturated_fats"],
  omega_3: ["omega_3"],
  cholesterol: ["cholesterol", "cholesterin", "colesterol"],
  starch: ["starch", "starke"],
  potassium: ["potassium", "kalium", "potasio"],
  calcium: ["calcium", "kalzium", "calcio"],
  iron: ["iron", "eisen", "hierro", "fer"],
  magnesium: ["magnesium", "magnesio"],
  phosphorus: ["phosphorus", "phosphor", "fosforo"],
  zinc: ["zinc", "zink"],
  copper: ["copper", "kupfer"],
  manganese: ["manganese", "mangan"],
  selenium: ["selenium", "selen"],
  iodine: ["iodine", "jod"],
  vitamin_a: ["vitamin_a"],
  vitamin_c: ["vitamin_c"],
  vitamin_d: ["vitamin_d"],
  vitamin_e: ["vitamin_e"],
  vitamin_k: ["vitamin_k"],
  thiamin: ["thiamin", "thiamine", "b1_thiamine", "vitamin_b1"],
  riboflavin: ["riboflavin", "b2_riboflavin", "vitamin_b2"],
  niacin: ["niacin", "b3_niacin", "vitamin_b3"],
  vitamin_b6: ["vitamin_b6", "b6_pyridoxine"],
  folate: ["folate", "folsaure", "folic_acid"],
  vitamin_b12: ["vitamin_b12", "b12_cobalamin"],
};

/** Milligrams in one of each mass unit a header can state. */
const MG: Partial<Record<HeaderUnit, number>> = { kg: 1_000_000, g: 1000, mg: 1, "µg": 0.001 };
const OTHER_UNITS = new Map<string, HeaderUnit>(OTHER_NUTRIENTS.map((nutrient) => [nutrient.code, nutrient.unit]));
const HEADLINE_UNITS = new Map<string, HeaderUnit>(HEADLINE_NUTRIENTS.map((nutrient) => [nutrient.key, nutrient.unit]));
/** The unit a nutrient field is stored in; null for fields that are not nutrients. */
const fieldUnit = (field: DiaryField): HeaderUnit | null => HEADLINE_UNITS.get(field) ?? OTHER_UNITS.get(field) ?? null;
/** Other nutrients every surveyed export writes in the stored unit (milligrams; grams for the fats) when the header gives no unit. The rest (vitamins, calcium, iron) are often percentages of a daily value, so they need a stated unit. */
const UNITLESS_MG = new Set<DiaryField>(["cholesterol", "potassium", "monounsaturated_fat", "polyunsaturated_fat"]);

/**
 * By what to multiply a column's numbers to get the field's unit; null when the header
 * states a unit that cannot be converted (a percentage, international units).
 */
export function columnFactor(field: DiaryField, header: HeaderName): number | null {
  const target = fieldUnit(field);
  if (!target || field === "energyKcal") return 1;
  if (header.unit === null) return HEADLINE_UNITS.has(field) || UNITLESS_MG.has(field) ? 1 : null;
  const from = MG[header.unit];
  return from === undefined ? null : from / MG[target]!;
}

function usable(field: DiaryField, header: HeaderName): boolean {
  if (field === "energyKcal") return header.unit === null || header.unit === "kcal" || header.unit === "kJ";
  return fieldUnit(field) === null || columnFactor(field, header) !== null;
}

/**
 * Matches columns to fields by their headers. Each column is used once; where two
 * columns could hold a field, the better-known name wins, and for energy a column in
 * kilocalories wins over one in kilojoules.
 */
export function proposeMapping(headers: string[]): DiaryMapping {
  const names = headers.map(readHeader);
  const mapping: DiaryMapping = {};
  const taken = new Set<number>();
  for (const field of DIARY_FIELDS) {
    let found = -1;
    for (const alias of ALIASES[field]) {
      const matches = names.flatMap((name, index) => (name.key === alias && !taken.has(index) && usable(field, name) ? [index] : []));
      if (matches.length === 0) continue;
      found = field === "energyKcal" ? (matches.find((index) => names[index]!.unit === "kcal") ?? matches[0]!) : matches[0]!;
      break;
    }
    if (found === -1 && field === "addedSugarG") found = names.findIndex((name, index) => !taken.has(index) && /added_sugar|sugars?_added|free_sugar|zugesetzte[rn]?_zucker/.test(name.key) && usable(field, name));
    if (found === -1) continue;
    mapping[field] = found;
    taken.add(found);
  }
  return mapping;
}

/** Which app wrote a file, judged by the columns only that app writes together. Null when it could be anything. */
export function detectApp(headers: string[]): ImportApp | null {
  const keys = new Set(headers.map((header) => readHeader(header).key));
  const has = (...wanted: string[]) => wanted.every((key) => keys.has(key));
  if (has("meal_id", "item_name", "totals_only")) return "dynadash";
  if (has("deleted", "name", "meal") && (has("icon") || has("units"))) return "loseit";
  if (has("food_name", "amount") && (has("day") || has("date")) && (has("group") || has("category"))) return "cronometer";
  if (has("food_name", "serving_size")) return "macrofactor";
  if (has("date", "meal", "calories") && !has("food_name") && !has("name") && !has("food")) return "myfitnesspal";
  return null;
}

/** Meal names other apps and languages use, folded as readHeader folds headers. Anything else has no type ("other") and keeps its own wording as the meal's title. */
const MEAL_WORDS: Record<string, MealType> = {
  breakfast: "breakfast", fruhstuck: "breakfast", desayuno: "breakfast", petit_dejeuner: "breakfast", colazione: "breakfast", ontbijt: "breakfast",
  second_breakfast: "second_breakfast", elevenses: "second_breakfast", zweites_fruhstuck: "second_breakfast",
  lunch: "lunch", mittagessen: "lunch", almuerzo: "lunch", dejeuner: "lunch", pranzo: "lunch",
  afternoon_snack: "afternoon_snack", afternoon_tea: "afternoon_snack",
  dinner: "dinner", abendessen: "dinner", cena: "dinner", diner: "dinner", avondeten: "dinner", evening_meal: "dinner",
  supper: "supper",
  pre_workout: "pre_workout", preworkout: "pre_workout", post_workout: "post_workout", postworkout: "post_workout",
  snack: "snack", zwischenmahlzeit: "snack", merienda: "snack", collation: "snack", spuntino: "snack", morning_snack: "snack", evening_snack: "snack", late_night_snack: "snack", anytime: "snack",
  drink: "drink", beverage: "drink", getranke: "drink", bebidas: "drink",
  other: "other",
};

/** The meal type a source's wording stands for, or null when it is none Dynadash knows. Never guessed from a time of day. */
export function readMealType(label: string | undefined): MealType | null {
  if (isEmptyCell(label)) return null;
  const key = readHeader(label!).key;
  return [key, key.replace(/s$/, ""), key.replace(/es$/, "")].flatMap((word) => (Object.hasOwn(MEAL_WORDS, word) ? [MEAL_WORDS[word]!] : []))[0] ?? null;
}

// ---------- a file to meals ----------

export interface DiaryOptions {
  /** The app the file came from, when the person says; otherwise it is detected. */
  app?: ImportApp | undefined;
  /** Changes to the proposed mapping: a column position (0 = first) or exact header text per field, or null to leave a field unmapped. */
  mapping?: Partial<Record<string, number | string | null>> | undefined;
  dateOrder?: DateOrder | undefined;
  energyUnit?: EnergyUnit | undefined;
  delimiter?: CsvDelimiter | undefined;
  decimalComma?: boolean | undefined;
  /** meals (default): food lines of one meal on one day become one meal with items. lines: every line is a meal of its own. */
  grouping?: "meals" | "lines" | undefined;
  /** When the text is a later part of a longer file: how many lines came before this part's first data line, so reported lines match the file. */
  lineOffset?: number | undefined;
}

export type DiaryProblemCode = "no_date" | "bad_date" | "no_name" | "bad_value" | "unusable";
export interface DiaryProblem {
  /** Line of the file (1 = first line). */
  line: number;
  code: DiaryProblemCode;
  /** What is wrong with the line, for the person. */
  message: string;
}

export interface DiaryColumn {
  index: number;
  header: string;
  /** What the column is read as; null = not imported. */
  field: DiaryField | null;
  /** The first value in the column, to recognise it by. */
  example: string | null;
}

export interface DiaryPreview {
  /** False when nothing can be imported as things stand; `notes` say what to change. */
  usable: boolean;
  app: ImportApp | null;
  appName: string | null;
  file: { delimiter: CsvDelimiter; decimalComma: boolean; encoding: string; dataLines: number };
  columns: DiaryColumn[];
  mapping: DiaryMapping;
  /** How dates and energy were read. `dateOrderCertain: false` means the order of day and month is a guess: confirm it with the person. */
  settings: { dateOrder: DateOrder; dateOrderCertain: boolean; energyUnit: EnergyUnit; energyUnitFrom: "header" | "values" | "default" | "chosen"; grouping: "meals" | "lines" };
  /** The meals that will be imported, in file order: the input for import_meals. */
  meals: ImportMeal[];
  /** Lines that will not be imported, and why. */
  problems: DiaryProblem[];
  /** Lines left out on purpose: empty, sums, and entries the source marks as deleted. */
  skipped: { blank: number; totals: number; deleted: number };
  counts: { meals: number; items: number; days: number; from: string | null; to: string | null; withoutTime: number; withoutEnergy: number; energyKcal: number };
  /** Meals that are exact copies of an earlier meal in the same file; each is still imported. */
  repeatsInFile: number;
  /** Things the person should know before confirming, in plain sentences. */
  notes: string[];
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const TRUE_WORDS = new Set(["true", "yes", "1", "y", "x", "ja"]);
const snake = (key: string) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

interface Line {
  line: number;
  date: string;
  time: string | null;
  utcOffsetMinutes: number | null;
  timeZone: string | null;
  label: string | null;
  mealName: string | null;
  mealId: string | null;
  note: string | null;
  totalsOnly: boolean;
  item: ImportItem | null;
  figures: Partial<Record<HeadlineNutrient, number>>;
  otherNutrients: Record<string, number>;
}

function resolveMapping(table: CsvTable, overrides: DiaryOptions["mapping"], notes: string[]): DiaryMapping {
  const mapping = proposeMapping(table.headers);
  for (const [field, target] of Object.entries(overrides ?? {})) {
    if (!isDiaryField(field)) {
      notes.push(`"${field}" is not a field a column can be mapped to, so that part of the mapping was ignored.`);
      continue;
    }
    if (target === null || target === undefined) {
      delete mapping[field];
      continue;
    }
    const index = typeof target === "number" ? target : table.headers.findIndex((header) => header.toLowerCase() === target.trim().toLowerCase());
    if (!Number.isInteger(index) || index < 0 || index >= table.headers.length) {
      notes.push(`The mapping for ${field} names a column that is not in the file (${JSON.stringify(target)}), so it was ignored.`);
      continue;
    }
    // A column holds one thing: what it was proposed for gives way.
    for (const other of DIARY_FIELDS) if (mapping[other] === index) delete mapping[other];
    mapping[field] = index;
  }
  return mapping;
}

/**
 * Reads a diary export and returns everything a preview needs: what the file is, how its
 * columns were understood, the meals that would be imported and the lines that would not.
 * Nothing here knows what is already stored; the server adds which meals are duplicates.
 * Throws CsvFileError when the input is not text.
 */
export function readDiaryCsv(input: string | Uint8Array, options: DiaryOptions = {}): DiaryPreview {
  const table = parseCsv(input, { delimiter: options.delimiter, decimalComma: options.decimalComma });
  const notes: string[] = [];
  const names = table.headers.map(readHeader);
  const mapping = resolveMapping(table, options.mapping, notes);
  const app = options.app ?? detectApp(table.headers);
  const grouping = options.grouping ?? "meals";
  const column = (field: DiaryField) => mapping[field] ?? -1;
  const cells = (field: DiaryField) => (column(field) < 0 ? [] : table.rows.map((row) => row[column(field)]!).filter((cell) => !isEmptyCell(cell)));

  const detectedOrder = detectDateOrder(cells("date"));
  const dateOrder = options.dateOrder ?? detectedOrder.order;
  const energyColumn = column("energyKcal");
  const detectedEnergy = energyColumn < 0 ? { unit: "kcal" as EnergyUnit, from: "default" as const } : detectEnergyUnit(table.headers[energyColumn]!, table.rows.flatMap((row) => readNumber(row[energyColumn], table.decimalComma) ?? []));
  const energyUnit = options.energyUnit ?? detectedEnergy.unit;

  const fieldByColumn = new Map<number, DiaryField>(DIARY_FIELDS.flatMap((field) => (mapping[field] === undefined ? [] : [[mapping[field], field] as [number, DiaryField]])));
  const preview: DiaryPreview = {
    usable: false,
    app,
    appName: app ? IMPORT_APP_NAMES[app] : null,
    file: { delimiter: table.delimiter, decimalComma: table.decimalComma, encoding: table.encoding, dataLines: table.rows.length },
    columns: table.headers.map((header, index) => ({ index, header, field: fieldByColumn.get(index) ?? null, example: table.rows.map((row) => row[index]!).find((cell) => !isEmptyCell(cell)) ?? null })),
    mapping,
    settings: { dateOrder, dateOrderCertain: options.dateOrder !== undefined || detectedOrder.certain, energyUnit, energyUnitFrom: options.energyUnit !== undefined ? "chosen" : detectedEnergy.from, grouping },
    meals: [],
    problems: [],
    skipped: { ...table.skipped, deleted: 0 },
    counts: { meals: 0, items: 0, days: 0, from: null, to: null, withoutTime: 0, withoutEnergy: 0, energyKcal: 0 },
    repeatsInFile: 0,
    notes,
  };
  if (table.headers.length === 0) {
    notes.push("The file is empty.");
    return preview;
  }
  if (column("date") < 0) {
    notes.push(`No column with the date was found. Say which column holds it (mapping: {"date": "<header>"}). The columns are: ${table.headers.map((header) => `"${header}"`).join(", ")}.`);
    return preview;
  }
  const nutrientFields = DIARY_FIELDS.filter((field) => fieldUnit(field) !== null && mapping[field] !== undefined);
  if (column("name") < 0 && column("mealType") < 0 && column("mealName") < 0) {
    notes.push("No column with a food name or a meal was found, so the entries would have nothing to be called. Map one of them (name or mealType).");
    return preview;
  }
  if (nutrientFields.length === 0) {
    notes.push("No column with nutrient figures was found. Map at least the energy column (energyKcal).");
    return preview;
  }

  // What the headers say and the mapping could not use.
  const unmapped = preview.columns.filter((entry) => entry.field === null && entry.header !== "");
  const key = (index: number) => names[index]!.key;
  if (unmapped.some((entry) => /^(salt|salz|sel|sal)$/.test(key(entry.index)))) notes.push("A salt column is not imported: salt is not sodium (about 2.5 times as much), and Dynadash stores sodium.");
  if (unmapped.some((entry) => /^net_carbs/.test(key(entry.index)))) notes.push("A net carbs column is not imported: Dynadash stores total carbohydrate.");
  const unreadable = unmapped.filter((entry) => names[entry.index]!.unit === "%" || names[entry.index]!.unit === "IU");
  if (unreadable.length) notes.push(`${unreadable.map((entry) => `"${entry.header}"`).join(", ")} ${unreadable.length === 1 ? "is" : "are"} in percent or international units, which cannot be converted, and ${unreadable.length === 1 ? "is" : "are"} not imported.`);
  const ignored = unmapped.filter((entry) => !unreadable.includes(entry) && !/^(salt|salz|sel|sal|net_carbs.*)$/.test(key(entry.index)));
  if (ignored.length) notes.push(`Not imported, because Dynadash has no place for ${ignored.length === 1 ? "it" : "them"} or could not tell what ${ignored.length === 1 ? "it is" : "they are"}: ${ignored.map((entry) => `"${entry.header}"`).join(", ")}.`);
  if (!preview.settings.dateOrderCertain) {
    notes.push(
      dateOrder === "ymd"
        ? "The date column mixes ways of writing dates; lines that do not start with the year are listed as problems."
        : `The dates can be read day-first or month-first; they were read ${dateOrder === "dmy" ? "day/month/year" : "month/day/year"}. Confirm this with the user, or set dateOrder.`,
    );
  }
  if (energyColumn >= 0 && preview.settings.energyUnitFrom === "values") notes.push(`The energy column does not state its unit; from its values it was read as ${energyUnit}. Check a meal in the preview, or set energyUnit.`);
  if (energyColumn < 0) notes.push("No energy column was found, so the meals will have no energy figure.");
  if (table.unevenRows) notes.push(`${table.unevenRows} ${table.unevenRows === 1 ? "line has" : "lines have"} more or fewer cells than the header; missing cells were read as empty.`);

  // Own export: where each figure came from, in columns named after the nutrient.
  const sourceColumns = app === "dynadash" ? HEADLINE_KEYS.flatMap((nutrient) => {
    const index = names.findIndex((name) => name.key === `${snake(nutrient)}_source`);
    return index < 0 ? [] : [[nutrient, index] as const];
  }) : [];

  const problem = (line: number, code: DiaryProblemCode, message: string) => void preview.problems.push({ line, code, message });
  const offset = options.lineOffset ?? 0;
  const lines: Line[] = [];
  let shortened = 0;
  let badTimes = 0;
  table.rows.forEach((row, at) => {
    const line = table.lines[at]! + offset;
    // Dynadash's own export puts an apostrophe before text a spreadsheet would run as a formula; it comes off again here.
    const plain = (cell: string) => (app === "dynadash" && /^'[=+\-@]/.test(cell) ? cell.slice(1) : cell);
    const text = (field: DiaryField) => (column(field) < 0 || isEmptyCell(row[column(field)]) ? null : tidy(plain(row[column(field)]!)) || null);
    if (TRUE_WORDS.has((text("deleted") ?? "").toLowerCase())) {
      preview.skipped.deleted++;
      return;
    }
    const rawDate = text("date");
    if (rawDate === null) return problem(line, "no_date", "The line has no date.");
    const when = readDate(rawDate, dateOrder);
    if (!when) return problem(line, "bad_date", `"${rawDate}" is not a date that exists${dateOrder === "ymd" ? "" : ` when read ${dateOrder === "dmy" ? "day/month/year" : "month/day/year"}`}.`);
    const rawTime = text("time");
    const time = rawTime === null ? when.time : readTime(rawTime);
    if (rawTime !== null && time === null) badTimes++;

    const figures: Line["figures"] = {};
    const otherNutrients: Record<string, number> = {};
    for (const field of nutrientFields) {
      const raw = row[column(field)];
      if (isEmptyCell(raw)) continue;
      const value = readNumber(raw, table.decimalComma);
      if (value === null) return problem(line, "bad_value", `"${raw}" in column "${table.headers[column(field)]}" is not a number.`);
      const converted = field === "energyKcal" ? kcalFrom(value, energyUnit) : Number((value * columnFactor(field, names[column(field)]!)!).toFixed(3));
      const limit = HEADLINE_UNITS.has(field) ? IMPORT_NUTRIENT_LIMITS[field as HeadlineNutrient] : 1_000_000;
      if (converted < 0 || converted > limit) return problem(line, "bad_value", `${raw} in column "${table.headers[column(field)]}" is ${converted < 0 ? "negative" : "far too large"} for ${field}. Check that the column is mapped to the right figure and unit.`);
      if (HEADLINE_UNITS.has(field)) figures[field as HeadlineNutrient] = converted;
      else otherNutrients[field] = converted;
    }
    if (figures.sugarG !== undefined && figures.addedSugarG !== undefined && figures.addedSugarG > figures.sugarG + 0.05) {
      return problem(line, "bad_value", `Added sugar (${figures.addedSugarG} g) is above sugar (${figures.sugarG} g). The two columns may be swapped.`);
    }

    const name = text("name");
    const label = text("mealType");
    const mealName = text("mealName");
    if (name === null && label === null && mealName === null) return problem(line, "no_name", "The line names neither a food nor a meal.");
    let quantity: number | null = null;
    let unit = text("unit");
    if (column("quantity") >= 0) {
      const amount = readAmount(row[column("quantity")], table.decimalComma);
      quantity = amount.quantity !== null && amount.quantity > 0 && amount.quantity <= 100_000 ? amount.quantity : null;
      unit ??= amount.unit;
    }
    if (name !== null && name.length > IMPORT_MAX_NAME) shortened++;
    const sources = Object.fromEntries(sourceColumns.flatMap(([nutrient, index]) => (isEmptyCell(row[index]) || figures[nutrient] === undefined ? [] : [[nutrient, row[index]!]])));
    const item: ImportItem | null =
      name === null
        ? null
        : { line, name: cut(name, IMPORT_MAX_NAME), ...(quantity === null ? {} : { quantity }), ...(unit === null ? {} : { unit: cut(unit, 24) }), ...figures, ...(Object.keys(otherNutrients).length ? { otherNutrients } : {}), ...(Object.keys(sources).length ? { sources } : {}) };
    const offsetSeconds = column("utcOffsetSeconds") < 0 ? null : readNumber(row[column("utcOffsetSeconds")]);
    lines.push({
      line, date: when.date, time, utcOffsetMinutes: time === null ? null : offsetSeconds !== null ? Math.round(offsetSeconds / 60) : when.utcOffsetMinutes, timeZone: text("timeZone"), label, mealName,
      mealId: text("mealId"), note: text("note"), totalsOnly: TRUE_WORDS.has((text("totalsOnly") ?? "").toLowerCase()), item, figures, otherNutrients,
    });
  });

  // Lines to meals. A line without a food name is a meal given as totals; lines with one are items.
  const groups = new Map<string, Line[]>();
  for (const entry of lines) {
    let groupKey = `line:${entry.line}`;
    if (grouping === "meals" && entry.item !== null && !entry.totalsOnly) {
      if (entry.mealId !== null) groupKey = `id:${entry.mealId}`;
      else if (entry.label !== null || entry.mealName !== null) groupKey = `${entry.date}|${(entry.label ?? "").toLowerCase()}|${(entry.mealName ?? "").toLowerCase()}`;
      else if (entry.time !== null) groupKey = `${entry.date}|at ${entry.time}`;
    }
    const group = groups.get(groupKey);
    if (group) group.push(entry);
    else groups.set(groupKey, [entry]);
  }
  const origin = app && app !== "dynadash" && app !== "other" ? ` (${IMPORT_APP_NAMES[app]})` : "";
  for (const group of groups.values()) {
    const first = group[0]!;
    const type = readMealType(first.label ?? undefined);
    // A meal's own wording is kept as its title when it is not one of Dynadash's types.
    const title = first.mealName ?? (first.label !== null && type === null ? first.label : null);
    const times = group.flatMap((entry) => entry.time ?? []).sort();
    const notesOfMeal = [...new Set(group.flatMap((entry) => entry.note ?? []))].join("; ");
    const totals = first.item === null || first.totalsOnly;
    const items: ImportItem[] = totals
      ? [{ line: first.line, name: cut(first.item?.name ?? `${title ?? first.label ?? "Meal"}${origin}`, IMPORT_MAX_NAME), ...first.figures, ...(Object.keys(first.otherNutrients).length ? { otherNutrients: first.otherNutrients } : {}), ...(first.item?.sources ? { sources: first.item.sources } : {}) }]
      : group.map((entry) => entry.item!);
    for (let part = 0; part * IMPORT_MAX_ITEMS < items.length; part++) {
      const slice = items.slice(part * IMPORT_MAX_ITEMS, (part + 1) * IMPORT_MAX_ITEMS);
      const partTitle = part === 0 ? title : `${title ?? first.label ?? "Meal"} (part ${part + 1})`;
      const utcOffset = group.find((entry) => entry.time === times[0])?.utcOffsetMinutes ?? null;
      preview.meals.push({
        line: slice[0]!.line ?? first.line,
        date: first.date,
        ...(times[0] ? { time: times[0] } : {}),
        ...(times[0] && utcOffset !== null ? { utcOffsetMinutes: utcOffset } : {}),
        ...(first.timeZone ? { timeZone: first.timeZone } : {}),
        ...(type ? { mealType: type } : {}),
        ...(partTitle ? { name: cut(partTitle, IMPORT_MAX_MEAL_NAME) } : {}),
        ...(notesOfMeal ? { note: cut(notesOfMeal, IMPORT_MAX_NOTE) } : {}),
        ...(totals ? { totalsOnly: true } : {}),
        ...(first.mealId && part === 0 ? { sourceMealId: first.mealId } : {}),
        items: slice,
      });
    }
  }
  preview.meals.sort((a, b) => a.line - b.line);

  const seen = new Set<string>();
  const days = new Set<string>();
  for (const meal of preview.meals) {
    const print = importFingerprint(meal);
    if (seen.has(print)) preview.repeatsInFile++;
    seen.add(print);
    days.add(meal.date);
    preview.counts.items += meal.totalsOnly ? 0 : meal.items.length;
    if (meal.time === undefined) preview.counts.withoutTime++;
    const energy = meal.items.flatMap((item) => item.energyKcal ?? []);
    if (energy.length < meal.items.length) preview.counts.withoutEnergy++;
    preview.counts.energyKcal += energy.reduce((sum, value) => sum + value, 0);
  }
  const sortedDays = [...days].sort();
  Object.assign(preview.counts, { meals: preview.meals.length, days: days.size, from: sortedDays[0] ?? null, to: sortedDays.at(-1) ?? null, energyKcal: Number(preview.counts.energyKcal.toFixed(1)) });
  preview.usable = preview.meals.length > 0;

  if (preview.counts.withoutTime) notes.push(`${preview.counts.withoutTime} of ${preview.meals.length} meals have no time of day in the file; they are placed at 12:00 on their date.`);
  if (badTimes) notes.push(`${badTimes} ${badTimes === 1 ? "time" : "times"} could not be read; ${badTimes === 1 ? "that line keeps its date" : "those lines keep their date"}.`);
  if (shortened) notes.push(`${shortened} food ${shortened === 1 ? "name is" : "names are"} longer than ${IMPORT_MAX_NAME} characters and will be shortened.`);
  if (preview.counts.withoutEnergy && energyColumn >= 0) notes.push(`${preview.counts.withoutEnergy} ${preview.counts.withoutEnergy === 1 ? "meal has" : "meals have"} lines without an energy figure; they are imported with it missing, not as zero.`);
  if (preview.repeatsInFile) notes.push(`${preview.repeatsInFile} ${preview.repeatsInFile === 1 ? "meal is an exact copy" : "meals are exact copies"} of an earlier one in the file; each is imported as a meal of its own.`);
  if (preview.skipped.deleted) notes.push(`${preview.skipped.deleted} ${preview.skipped.deleted === 1 ? "entry is" : "entries are"} marked as deleted in the file and left out.`);
  if (preview.skipped.totals) notes.push(`${preview.skipped.totals} ${preview.skipped.totals === 1 ? "line with sums was" : "lines with sums were"} left out, so nothing is counted twice.`);
  if (!preview.usable && preview.problems.length === 0) notes.push("The file has no entries to import.");
  return preview;
}


