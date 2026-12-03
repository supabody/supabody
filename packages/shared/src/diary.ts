/**
 * Reading a food diary export, for code that runs in a browser: the chat widget imports
 * `@dynadash/shared/diary` and gets the CSV reader and the nutrient tables without Zod.
 * Keep everything exported from here free of Zod and of Node and DOM types.
 */
export * from "./diary-csv.js";
export * from "./diary-import.js";
export * from "./nutrition.js";
export * from "./nutrition-rules.js";
