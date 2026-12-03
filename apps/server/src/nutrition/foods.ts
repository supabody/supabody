import { HEADLINE_KEYS, type NutrientValues, type OtherNutrientCode, type OtherNutrientValues } from "@supabody/shared";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { type FoodPortion, type FoodSource, offProducts, offSearches, usdaFoods, usdaSearches } from "../db/schema/index.js";
import { type Http, ProviderError, providerFetch, readJson } from "../providers/http.js";

/**
 * Food lookup in public databases: Open Food Facts (no key) and USDA FoodData
 * Central (optional key). Requests carry only the search text or barcode: never
 * a user id, an email or a cookie. Results are cached in Postgres, Open Food
 * Facts data in its own tables because of its share-alike licence.
 */

/** Sent with every lookup. Names the software only; no contact or user details. */
export const FOOD_LOOKUP_USER_AGENT = "Supabody-FoodLookup/1.0 (open-source self-hosted server; cached lookups)";

const OFF_PRODUCT_URL = "https://world.openfoodfacts.org/api/v2/product";
const OFF_SEARCH_URL = "https://search.openfoodfacts.org/search";
const USDA_SEARCH_URL = "https://api.nal.usda.gov/fdc/v1/foods/search";
const USDA_FOOD_URL = "https://api.nal.usda.gov/fdc/v1/food";
const OFF_FIELDS = "code,product_name,brands,quantity,serving_size,serving_quantity,nutrition_data_per,nutriments";
export const OFF_ATTRIBUTION = "Open Food Facts contributors (openfoodfacts.org), Open Database License";
export const USDA_ATTRIBUTION = "USDA FoodData Central (fdc.nal.usda.gov), public domain";

const DAY_MS = 86_400_000;
const PRODUCT_TTL_MS = 30 * DAY_MS;
const MISSING_TTL_MS = DAY_MS;
const SEARCH_TTL_MS = 7 * DAY_MS;

/** A food with nutrient figures for a stated amount (basisQuantity basisUnit). */
export interface FoodFacts {
  source: FoodSource;
  id: string;
  name: string;
  brand: string | null;
  barcode: string | null;
  /** The amount the figures are for: 100 g or 100 ml for database foods; the user's own serving for custom foods. */
  basisQuantity: number;
  basisUnit: string;
  /** One serving in basisUnit, when known. */
  servingQuantity: number | null;
  servingSize: string | null;
  nutrients: NutrientValues;
  otherNutrients: OtherNutrientValues;
  /** FoodData Central's kind of record: Foundation, SR Legacy, Survey (FNDDS) or Branded. */
  dataType?: string | null;
  /** True when Open Food Facts worked the added sugar out from the ingredients: an estimate, not a label figure. */
  addedSugarEstimated?: boolean;
  /** Portion sizes the database lists, in grams. Null or absent when they have not been fetched. */
  portions?: FoodPortion[] | null;
}

export class FoodLookupError extends Error {}

/** Open Food Facts codes are barcodes or other all-digit product codes; FoodData Central ids are whole numbers. */
const OFF_CODE = /^\d{1,24}$/;
const USDA_ID = /^\d{1,12}$/;
/** Whether `id` has the form that database's ids have. Anything else is never looked up, fetched or cached. */
export const isFoodId = (source: "open_food_facts" | "usda", id: string): boolean => (source === "usda" ? USDA_ID : OFF_CODE).test(id);

function number(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
const round = (value: number) => Number(value.toPrecision(6));
const scaled = (value: number | null, factor: number) => (value === null ? null : round(value * factor));

// ---------- Open Food Facts ----------

const offProductSchema = z.object({
  code: z.union([z.string(), z.number()]).transform(String),
  product_name: z.string().nullish(),
  brands: z.union([z.string(), z.array(z.string())]).nullish(),
  quantity: z.string().nullish(),
  serving_size: z.string().nullish(),
  serving_quantity: z.union([z.string(), z.number()]).nullish(),
  nutrition_data_per: z.string().nullish(),
  nutriments: z.record(z.string(), z.unknown()).nullish(),
});
export type OffProduct = z.infer<typeof offProductSchema>;

/** Open Food Facts gives every "_100g" amount in grams; these factors bring each to the catalogue's unit. */
const OFF_OTHER: Array<[key: string, code: OtherNutrientCode, factor: number]> = [
  ["monounsaturated-fat", "monounsaturated_fat", 1],
  ["polyunsaturated-fat", "polyunsaturated_fat", 1],
  ["omega-3-fat", "omega_3", 1],
  ["cholesterol", "cholesterol", 1e3],
  ["starch", "starch", 1],
  ["potassium", "potassium", 1e3],
  ["calcium", "calcium", 1e3],
  ["iron", "iron", 1e3],
  ["magnesium", "magnesium", 1e3],
  ["phosphorus", "phosphorus", 1e3],
  ["zinc", "zinc", 1e3],
  ["copper", "copper", 1e3],
  ["manganese", "manganese", 1e3],
  ["selenium", "selenium", 1e6],
  ["iodine", "iodine", 1e6],
  ["vitamin-a", "vitamin_a", 1e6],
  ["vitamin-c", "vitamin_c", 1e3],
  ["vitamin-d", "vitamin_d", 1e6],
  ["vitamin-e", "vitamin_e", 1e3],
  ["vitamin-k", "vitamin_k", 1e6],
  ["vitamin-b1", "thiamin", 1e3],
  ["vitamin-b2", "riboflavin", 1e3],
  ["vitamin-pp", "niacin", 1e3],
  ["vitamin-b6", "vitamin_b6", 1e3],
  ["vitamin-b9", "folate", 1e6],
  ["vitamin-b12", "vitamin_b12", 1e6],
];

/** Maps an Open Food Facts product to per-100 g (or per-100 ml) figures. Pure. */
export function mapOffProduct(raw: unknown): FoodFacts | null {
  const parsed = offProductSchema.safeParse(raw);
  if (!parsed.success) return null;
  const product = parsed.data;
  if (!OFF_CODE.test(product.code)) return null;
  const n = product.nutriments ?? {};
  const per100 = (key: string) => number(n[`${key}_100g`]);
  const kcal = per100("energy-kcal") ?? scaled(per100("energy-kj") ?? per100("energy"), 1 / 4.184);
  const nutrients: NutrientValues = {
    energyKcal: kcal === null ? null : round(kcal),
    proteinG: per100("proteins"),
    carbsG: per100("carbohydrates"),
    fatG: per100("fat"),
    fibreG: per100("fiber"),
    sugarG: per100("sugars"),
    addedSugarG: per100("added-sugars"),
    saturatedFatG: per100("saturated-fat"),
    transFatG: per100("trans-fat"),
    sodiumMg: scaled(per100("sodium"), 1000) ?? scaled(per100("salt"), 400),
    caffeineMg: scaled(per100("caffeine"), 1000),
    // Stated as % by volume; ethanol weighs 0.789 g per ml.
    alcoholG: scaled(per100("alcohol"), 0.789),
  };
  // Added sugar is part of sugar. A product that lists more of it than sugar has a data error: the figure is left out.
  if (nutrients.addedSugarG !== null && nutrients.sugarG !== null && nutrients.addedSugarG > nutrients.sugarG) nutrients.addedSugarG = null;
  // "~" marks a figure Open Food Facts estimated from the ingredient list.
  const addedSugarEstimated = nutrients.addedSugarG !== null && n["added-sugars_modifier"] === "~";
  const otherNutrients: OtherNutrientValues = {};
  for (const [key, code, factor] of OFF_OTHER) {
    const value = scaled(per100(key), factor);
    if (value !== null) otherNutrients[code] = value;
  }
  const brand = (Array.isArray(product.brands) ? product.brands[0] : product.brands?.split(",")[0])?.replace(/^[a-z]{2}:/, "").trim();
  return {
    source: "open_food_facts",
    id: product.code,
    name: product.product_name?.trim() || "Unnamed product",
    brand: brand || null,
    barcode: product.code,
    basisQuantity: 100,
    basisUnit: product.nutrition_data_per === "100ml" ? "ml" : "g",
    servingQuantity: number(product.serving_quantity) || null,
    servingSize: product.serving_size?.trim() || null,
    nutrients,
    otherNutrients,
    addedSugarEstimated,
  };
}

// ---------- USDA FoodData Central ----------

const usdaFoodSchema = z.object({
  fdcId: z.union([z.string(), z.number()]).transform(String),
  description: z.string(),
  dataType: z.string().nullish(),
  brandOwner: z.string().nullish(),
  brandName: z.string().nullish(),
  gtinUpc: z.string().nullish(),
  servingSize: z.number().nullish(),
  servingSizeUnit: z.string().nullish(),
  householdServingFullText: z.string().nullish(),
  // A search result gives nutrientNumber/unitName/value; a food's own record gives nutrient{number,unitName}/amount.
  foodNutrients: z
    .array(
      z.object({
        nutrientNumber: z.string().nullish(), unitName: z.string().nullish(), value: z.number().nullish(),
        nutrient: z.object({ number: z.string().nullish(), unitName: z.string().nullish() }).nullish(), amount: z.number().nullish(),
      }),
    )
    .default([]),
  foodPortions: z
    .array(z.object({ gramWeight: z.number().nullish(), amount: z.number().nullish(), modifier: z.string().nullish(), portionDescription: z.string().nullish(), measureUnit: z.object({ name: z.string().nullish() }).nullish() }))
    .nullish(),
});

const MAX_PORTIONS = 8;
/** The portion sizes a FoodData Central record lists, by label. The three kinds of record name them differently. */
function usdaPortions(rows: NonNullable<z.infer<typeof usdaFoodSchema>["foodPortions"]>): FoodPortion[] {
  const seen = new Set<string>();
  const portions: FoodPortion[] = [];
  for (const row of rows) {
    if (!row.gramWeight || row.gramWeight <= 0) continue;
    const unit = row.measureUnit?.name && row.measureUnit.name !== "undetermined" ? row.measureUnit.name : null;
    const described = row.portionDescription?.trim();
    const amount = Number((row.amount ?? 1).toFixed(2));
    const label = described && described !== "Quantity not specified" ? described : [amount, [unit, row.modifier?.trim()].filter(Boolean).join(", ")].filter((part) => part !== "").join(" ");
    if (!label || /^\d+(\.\d+)?$/.test(label)) continue;
    const key = `${label}|${row.gramWeight}`;
    if (seen.has(key)) continue;
    seen.add(key);
    portions.push({ label, grams: row.gramWeight });
  }
  return portions.sort((a, b) => a.label.localeCompare(b.label) || a.grams - b.grams).slice(0, MAX_PORTIONS);
}

/** USDA nutrient numbers, in order of preference, for each headline nutrient. Units already match. */
const USDA_HEADLINE: Record<keyof NutrientValues, string[]> = {
  energyKcal: ["208", "958", "957"],
  proteinG: ["203"],
  carbsG: ["205"],
  fatG: ["204"],
  fibreG: ["291"],
  sugarG: ["269", "269.3"],
  addedSugarG: ["539"],
  saturatedFatG: ["606"],
  transFatG: ["605"],
  sodiumMg: ["307"],
  caffeineMg: ["262"],
  alcoholG: ["221"],
};
const USDA_OTHER: Array<[numbers: string[], code: OtherNutrientCode]> = [
  [["645"], "monounsaturated_fat"],
  [["646"], "polyunsaturated_fat"],
  [["601"], "cholesterol"],
  [["209"], "starch"],
  [["306"], "potassium"],
  [["301"], "calcium"],
  [["303"], "iron"],
  [["304"], "magnesium"],
  [["305"], "phosphorus"],
  [["309"], "zinc"],
  [["312"], "copper"],
  [["315"], "manganese"],
  [["317"], "selenium"],
  [["320"], "vitamin_a"],
  [["401"], "vitamin_c"],
  [["328"], "vitamin_d"],
  [["323"], "vitamin_e"],
  [["430"], "vitamin_k"],
  [["404"], "thiamin"],
  [["405"], "riboflavin"],
  [["406"], "niacin"],
  [["415"], "vitamin_b6"],
  [["435", "417"], "folate"],
  [["418"], "vitamin_b12"],
];

/** Maps a FoodData Central search result to per-100 g (or per-100 ml) figures. Pure. */
export function mapUsdaFood(raw: unknown): FoodFacts | null {
  const parsed = usdaFoodSchema.safeParse(raw);
  if (!parsed.success) return null;
  const food = parsed.data;
  if (!USDA_ID.test(food.fdcId)) return null;
  const byNumber = new Map<string, number>();
  for (const nutrient of food.foodNutrients) {
    // The same number can appear in other units (e.g. energy in kJ under its own number); IU rows are skipped.
    const numberOf = nutrient.nutrientNumber ?? nutrient.nutrient?.number;
    const value = nutrient.value ?? nutrient.amount;
    const unitName = nutrient.unitName ?? nutrient.nutrient?.unitName;
    if (numberOf && typeof value === "number" && value >= 0 && unitName?.toUpperCase() !== "IU" && !byNumber.has(numberOf)) byNumber.set(numberOf, value);
  }
  const pick = (numbers: string[]) => {
    for (const candidate of numbers) if (byNumber.has(candidate)) return byNumber.get(candidate)!;
    return null;
  };
  const nutrients = Object.fromEntries(HEADLINE_KEYS.map((key) => [key, pick(USDA_HEADLINE[key])])) as NutrientValues;
  const otherNutrients: OtherNutrientValues = {};
  for (const [numbers, code] of USDA_OTHER) {
    const value = pick(numbers);
    if (value !== null) otherNutrients[code] = value;
  }
  const unit = food.servingSizeUnit?.toLowerCase() ?? "";
  const basisUnit = unit.startsWith("ml") ? "ml" : "g";
  const servingKnown = Boolean(food.servingSize) && (basisUnit === "ml" || unit.startsWith("g"));
  return {
    source: "usda",
    id: food.fdcId,
    name: food.description,
    brand: food.brandName?.trim() || food.brandOwner?.trim() || null,
    barcode: food.gtinUpc?.trim() || null,
    basisQuantity: 100,
    basisUnit,
    servingQuantity: servingKnown ? food.servingSize! : null,
    servingSize: food.householdServingFullText?.trim() || null,
    nutrients,
    otherNutrients,
    dataType: food.dataType?.trim() || null,
    portions: food.foodPortions ? usdaPortions(food.foodPortions) : null,
  };
}

// ---------- lookup with cache ----------

/** Allows a number of calls per minute; beyond that the caller is told to wait rather than queued. */
function limiter(perMinute: number) {
  const calls: number[] = [];
  return (host: string) => {
    const now = Date.now();
    while (calls.length && calls[0]! < now - 60_000) calls.shift();
    if (calls.length >= perMinute) throw new ProviderError("rate_limited", `Lookups at ${host} are paused for a moment to respect its limits`, 60);
    calls.push(now);
  };
}

/**
 * One user's share of a limit. The limits above are for the whole server, so without
 * this a single user could use them up and leave everyone else without food search.
 * Held in memory only, keyed by user id; the id is never sent or stored anywhere.
 */
function userBudget(perMinute: number) {
  const calls = new Map<string, number[]>();
  const recent = (userId: string, now: number) => {
    const list = (calls.get(userId) ?? []).filter((at) => at >= now - 60_000);
    if (list.length) calls.set(userId, list);
    else calls.delete(userId);
    return list;
  };
  return {
    /** Throws when this user has used their share for the minute. Does not count as a call. */
    check(userId: string, host: string) {
      if (recent(userId, Date.now()).length >= perMinute) throw new ProviderError("rate_limited", `This user's lookups at ${host} are paused for a moment`, 60);
    },
    record(userId: string) {
      const now = Date.now();
      if (calls.size > 10_000) for (const key of calls.keys()) recent(key, now);
      calls.set(userId, [...recent(userId, now), now]);
    },
  };
}

function rowNutrients(row: NutrientValues): NutrientValues {
  return Object.fromEntries(HEADLINE_KEYS.map((key) => [key, row[key]])) as NutrientValues;
}

function offRowToFood(row: typeof offProducts.$inferSelect): FoodFacts {
  return {
    source: "open_food_facts", id: row.code, name: row.name ?? "Unnamed product", brand: row.brand, barcode: row.code, basisQuantity: 100, basisUnit: row.basisUnit,
    servingQuantity: row.servingQuantity, servingSize: row.servingSize, nutrients: rowNutrients(row), otherNutrients: row.otherNutrients, addedSugarEstimated: row.addedSugarEstimated,
  };
}
function usdaRowToFood(row: typeof usdaFoods.$inferSelect): FoodFacts {
  return {
    source: "usda", id: row.fdcId, name: row.name, brand: row.brand, barcode: row.barcode, basisQuantity: 100, basisUnit: row.basisUnit,
    servingQuantity: row.servingQuantity, servingSize: row.servingSize, nutrients: rowNutrients(row), otherNutrients: row.otherNutrients, dataType: row.dataType, portions: row.portions,
  };
}

const hasFigures = (food: FoodFacts) => food.nutrients.energyKcal !== null || food.nutrients.proteinG !== null || food.nutrients.carbsG !== null || food.nutrients.fatG !== null;
const fresh = (fetchedAt: Date, ttl: number) => Date.now() - fetchedAt.getTime() < ttl;
const normaliseQuery = (query: string) => query.trim().toLowerCase().replace(/\s+/g, " ");
const sameBarcode = (a: string, b: string) => a.replace(/^0+/, "") === b.replace(/^0+/, "");

export interface FoodSearchResult {
  foods: FoodFacts[];
  /** Databases that could not be reached this time, with the reason. */
  unavailable: Array<{ source: "open_food_facts" | "usda"; reason: string }>;
}

/**
 * `userId` says on whose behalf a lookup is made. It only counts that user's requests
 * against their share of the server's rate limits; it never leaves this process.
 */
export interface FoodLookup {
  /** Which databases this server can ask. */
  sources: Array<"open_food_facts" | "usda">;
  search(query: string, limit: number, userId: string): Promise<FoodSearchResult>;
  barcode(code: string, userId: string): Promise<FoodSearchResult>;
  /** A food seen before, by database and id. Open Food Facts products are fetched when not cached. Null for an id that database could not have. */
  get(source: "open_food_facts" | "usda", id: string, userId: string): Promise<FoodFacts | null>;
  /**
   * One food with everything known about it, including the portion sizes FoodData Central
   * lists. Fetches the food's own record when it is not cached (USDA needs the server's key).
   */
  detail(source: "open_food_facts" | "usda", id: string, userId: string): Promise<FoodFacts | null>;
}

/** Each user's share of the per-minute limits, as a fraction of the server-wide limit. */
const USER_SHARE = 0.5;

export function createFoodLookup(deps: {
  db: Db;
  http?: Http | undefined;
  usdaApiKey?: string | undefined;
  /** Server-wide requests per minute to each database; the defaults follow the databases' own rules. */
  limits?: { offProductsPerMinute?: number; offSearchesPerMinute?: number; usdaPerMinute?: number } | undefined;
}): FoodLookup {
  const { db } = deps;
  const http: Http = deps.http ?? fetch;
  const headers = { "user-agent": FOOD_LOOKUP_USER_AGENT, accept: "application/json" };
  // Open Food Facts asks for at most 100 product reads and 10 searches a minute; FoodData Central allows 1000 calls an hour per key.
  const guard = (perMinute: number, host: string) => {
    const all = limiter(perMinute);
    const each = userBudget(Math.max(1, Math.floor(perMinute * USER_SHARE)));
    // The user's own share is checked first, so a user over their share never uses up the server's.
    return (userId: string) => {
      each.check(userId, host);
      all(host);
      each.record(userId);
    };
  };
  const offProductLimit = guard(deps.limits?.offProductsPerMinute ?? 60, "Open Food Facts");
  const offSearchLimit = guard(deps.limits?.offSearchesPerMinute ?? 8, "Open Food Facts");
  const usdaLimit = guard(deps.limits?.usdaPerMinute ?? 15, "FoodData Central");

  async function storeOff(food: FoodFacts): Promise<void> {
    const values = { name: food.name, brand: food.brand, servingSize: food.servingSize, servingQuantity: food.servingQuantity, basisUnit: food.basisUnit as "g" | "ml", ...food.nutrients, otherNutrients: food.otherNutrients, addedSugarEstimated: food.addedSugarEstimated ?? false, found: true, fetchedAt: new Date() };
    await db.insert(offProducts).values({ code: food.id, ...values }).onConflictDoUpdate({ target: offProducts.code, set: values });
  }
  async function storeUsda(food: FoodFacts): Promise<void> {
    const values = { name: food.name, brand: food.brand, barcode: food.barcode, servingSize: food.servingSize, servingQuantity: food.servingQuantity, basisUnit: food.basisUnit as "g" | "ml", ...food.nutrients, otherNutrients: food.otherNutrients, dataType: food.dataType ?? null, fetchedAt: new Date(),
      // A search result carries no portions: the ones fetched earlier with the food's own record are kept.
      ...(food.portions ? { portions: food.portions } : {}),
    };
    await db.insert(usdaFoods).values({ fdcId: food.id, ...values }).onConflictDoUpdate({ target: usdaFoods.fdcId, set: values });
  }

  async function offByCode(code: string, userId: string): Promise<FoodFacts | null> {
    if (!isFoodId("open_food_facts", code)) return null;
    const [cached] = await db.select().from(offProducts).where(eq(offProducts.code, code));
    if (cached && fresh(cached.fetchedAt, cached.found ? PRODUCT_TTL_MS : MISSING_TTL_MS)) return cached.found ? offRowToFood(cached) : null;
    offProductLimit(userId);
    let body: { status?: number; product?: unknown } | null;
    try {
      body = await readJson(await providerFetch(http, `${OFF_PRODUCT_URL}/${encodeURIComponent(code)}.json?fields=${OFF_FIELDS}`, { headers }));
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind !== "not_found") throw error;
      body = null;
    }
    const food = body?.status === 1 && body.product ? mapOffProduct({ code, ...(body.product as object) }) : null;
    if (!food) {
      const missing = { found: false, fetchedAt: new Date() };
      await db.insert(offProducts).values({ code, ...missing }).onConflictDoUpdate({ target: offProducts.code, set: missing });
      return null;
    }
    await storeOff({ ...food, id: code, barcode: code });
    return { ...food, id: code, barcode: code };
  }

  async function offSearch(query: string, limit: number, userId: string): Promise<FoodFacts[]> {
    const [cached] = await db.select().from(offSearches).where(eq(offSearches.query, query));
    if (cached && fresh(cached.fetchedAt, SEARCH_TTL_MS)) {
      const rows = cached.codes.length ? await db.select().from(offProducts).where(inArray(offProducts.code, cached.codes)) : [];
      const byCode = new Map(rows.map((row) => [row.code, row]));
      return cached.codes.flatMap((code) => (byCode.get(code)?.found ? [offRowToFood(byCode.get(code)!)] : [])).slice(0, limit);
    }
    offSearchLimit(userId);
    const url = `${OFF_SEARCH_URL}?${new URLSearchParams({ q: query, page_size: "20", fields: OFF_FIELDS })}`;
    const body = await readJson<{ hits?: unknown[] }>(await providerFetch(http, url, { headers }));
    const foods = (body?.hits ?? []).flatMap((hit) => mapOffProduct(hit) ?? []).filter(hasFigures);
    for (const food of foods) await storeOff(food);
    const record = { codes: foods.map((food) => food.id), fetchedAt: new Date() };
    await db.insert(offSearches).values({ query, ...record }).onConflictDoUpdate({ target: offSearches.query, set: record });
    return foods.slice(0, limit);
  }

  async function usdaFetch(query: string, dataType: string, userId: string): Promise<FoodFacts[]> {
    usdaLimit(userId);
    const url = `${USDA_SEARCH_URL}?${new URLSearchParams({ query, pageSize: "20", dataType })}`;
    // The key travels in a header, so it never appears in a logged address.
    const body = await readJson<{ foods?: unknown[] }>(await providerFetch(http, url, { headers: { ...headers, "x-api-key": deps.usdaApiKey! } }));
    const foods = (body?.foods ?? []).flatMap((food) => mapUsdaFood(food) ?? []).filter(hasFigures);
    for (const food of foods) await storeUsda(food);
    return foods;
  }

  async function usdaSearch(query: string, limit: number, userId: string): Promise<FoodFacts[]> {
    const [cached] = await db.select().from(usdaSearches).where(eq(usdaSearches.query, query));
    if (cached && fresh(cached.fetchedAt, SEARCH_TTL_MS)) {
      const rows = cached.fdcIds.length ? await db.select().from(usdaFoods).where(inArray(usdaFoods.fdcId, cached.fdcIds)) : [];
      const byId = new Map(rows.map((row) => [row.fdcId, row]));
      return cached.fdcIds.flatMap((id) => (byId.has(id) ? [usdaRowToFood(byId.get(id)!)] : [])).slice(0, limit);
    }
    const foods = await usdaFetch(query, "Foundation,SR Legacy,Survey (FNDDS),Branded", userId);
    const record = { fdcIds: foods.map((food) => food.id), fetchedAt: new Date() };
    await db.insert(usdaSearches).values({ query, ...record }).onConflictDoUpdate({ target: usdaSearches.query, set: record });
    return foods.slice(0, limit);
  }

  const reason = (error: unknown) => {
    if (error instanceof ProviderError) return error.kind === "rate_limited" ? "busy; try again in a minute" : error.kind === "credentials" ? "the server's API key was refused" : "not reachable right now";
    throw error;
  };

  return {
    sources: deps.usdaApiKey ? ["open_food_facts", "usda"] : ["open_food_facts"],

    async search(rawQuery, limit, userId) {
      const query = normaliseQuery(rawQuery);
      const result: FoodSearchResult = { foods: [], unavailable: [] };
      const [off, usda] = await Promise.allSettled([offSearch(query, limit, userId), deps.usdaApiKey ? usdaSearch(query, limit, userId) : Promise.resolve([])]);
      // Generic foods (USDA) first: they are what most "an apple", "rice" questions mean.
      if (usda.status === "fulfilled") result.foods.push(...usda.value);
      else result.unavailable.push({ source: "usda", reason: reason(usda.reason) });
      if (off.status === "fulfilled") result.foods.push(...off.value);
      else result.unavailable.push({ source: "open_food_facts", reason: reason(off.reason) });
      return result;
    },

    async barcode(code, userId) {
      const result: FoodSearchResult = { foods: [], unavailable: [] };
      if (!isFoodId("open_food_facts", code)) return result;
      try {
        const food = await offByCode(code, userId);
        if (food) result.foods.push(food);
      } catch (error) {
        result.unavailable.push({ source: "open_food_facts", reason: reason(error) });
      }
      if (result.foods.length === 0 && deps.usdaApiKey) {
        try {
          const [cached] = await db.select().from(usdaFoods).where(eq(usdaFoods.barcode, code));
          const match = cached ? usdaRowToFood(cached) : (await usdaFetch(code, "Branded", userId)).find((food) => food.barcode !== null && sameBarcode(food.barcode, code));
          if (match) result.foods.push(match);
        } catch (error) {
          result.unavailable.push({ source: "usda", reason: reason(error) });
        }
      }
      return result;
    },

    async get(source, id, userId) {
      if (!isFoodId(source, id)) return null;
      if (source === "open_food_facts") {
        const [cached] = await db.select().from(offProducts).where(eq(offProducts.code, id));
        // A product seen before stays usable when Open Food Facts cannot be reached.
        if (cached?.found) return offRowToFood(cached);
        return offByCode(id, userId);
      }
      const [cached] = await db.select().from(usdaFoods).where(eq(usdaFoods.fdcId, id));
      return cached ? usdaRowToFood(cached) : null;
    },

    async detail(source, id, userId) {
      if (source === "open_food_facts") return this.get(source, id, userId);
      if (!isFoodId(source, id)) return null;
      const [cached] = await db.select().from(usdaFoods).where(eq(usdaFoods.fdcId, id));
      if (cached?.portions && fresh(cached.fetchedAt, PRODUCT_TTL_MS)) return usdaRowToFood(cached);
      if (!deps.usdaApiKey) return cached ? usdaRowToFood(cached) : null;
      try {
        usdaLimit(userId);
        const body = await readJson(await providerFetch(http, `${USDA_FOOD_URL}/${encodeURIComponent(id)}`, { headers: { ...headers, "x-api-key": deps.usdaApiKey } }));
        const food = mapUsdaFood(body);
        if (!food || food.id !== id || !hasFigures(food)) return cached ? usdaRowToFood(cached) : null;
        // The food's own record has no brand, barcode or serving for generic foods; what a search stored is kept.
        const merged: FoodFacts = { ...food, brand: food.brand ?? cached?.brand ?? null, barcode: food.barcode ?? cached?.barcode ?? null, portions: food.portions ?? [] };
        await storeUsda(merged);
        return merged;
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        if (error.kind === "not_found") return cached ? usdaRowToFood(cached) : null;
        // A food seen before stays usable, without its portion list, when FoodData Central cannot be reached.
        if (cached) return usdaRowToFood(cached);
        throw error;
      }
    },
  };
}
