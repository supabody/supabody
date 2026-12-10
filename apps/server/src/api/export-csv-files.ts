import { HEADLINE_NUTRIENTS, NUTRIENT_SOURCES, NUTRIENT_SOURCE_LABELS, OTHER_NUTRIENTS } from "@supabody/shared";

/**
 * What the CSV form of the account export says about itself: how sections of the JSON
 * export become files, and the wording of README.txt. The data comes from the JSON
 * export (export.ts), so a section added there appears here as a file without any
 * change; this file only adds names and explanations.
 */

/** camelCase, as the JSON export names things, to the snake_case used for files and columns. */
export const snake = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();

export interface TableSpec {
  /** What the file holds, for the README. */
  note: string;
  /** Lists of records inside each row that become a file of their own. */
  children?: Record<string, { file: string; parent: string; value?: string }>;
  /** Objects inside each row whose entries become columns named `<key>_<entry>`. Other objects are written as JSON text in one cell. */
  spread?: Record<string, readonly string[]>;
}

const nutrientKeys = HEADLINE_NUTRIENTS.map((nutrient) => nutrient.key);
const itemSpread = { nutrientSources: nutrientKeys, otherNutrients: [] };

/** By file name without ".csv". A section with no entry is still exported, under its own name, without a description. */
export const TABLES: Record<string, TableSpec> = {
  export_info: { note: "When this export was made, and notes that apply to all of it." },
  account: { note: "Your account: id, email address, name and when it was created." },
  sign_in_methods: { note: "How you can sign in (for example by emailed link), without any secret." },
  profile: { note: "Your profile settings: name, time zone, units and the like." },
  consent_history: { note: "Every time you allowed or withdrew storage of a kind of data, or assistant access." },
  data_sources: { note: "Where records come from: one line per device, service, uploaded-file source or assistant. Other files point here with data_source_id." },
  connections: { note: "Services connected to your account and their state. Keys and tokens are not exported." },
  sync_runs: { note: "The most recent runs that fetched data from connected services, with their outcome." },
  assistant_grants: { note: "AI assistants you allowed to reach your data, and what you allowed." },
  athlete_settings: { note: "Thresholds and zones (for example threshold heart rate, FTP) with the date each applies from." },
  source_priorities: { note: "Which source is trusted first when two recorded the same thing." },
  activity_credit: { note: "The share of exercise energy counted against calorie intake, with the date each applies from." },
  notes: { note: "Notes your assistants saved about you (injuries, preferences, agreements)." },
  assistant_changes: { note: "Every change an assistant made to your data, with what it was before and after (as JSON text)." },
  scores: { note: "Computed daily scores such as training load." },
  received_payloads: { note: "Files you uploaded and data received from services, listed by name and checksum. Uploaded files are listed, not included." },
  meals: { note: "One line per meal: when it was eaten, its type, title and note. Deleted meals are included, with deleted_at set. The figures are in meal_items.csv.", children: { items: { file: "meal_items", parent: "meal_id" } } },
  meal_items: { note: "One line per food of a meal. Every nutrient figure of a meal is here, each with a column saying where it came from.", spread: itemSpread },
  food_diary: { note: "The food diary as one table: one line per food, with its meal's date, time and type beside it. Deleted meals are left out. This is the file to open in a spreadsheet, and the one Supabody can import again." },
  water: { note: "One line per drink of water logged." },
  custom_foods: { note: "Foods you defined yourself, with figures per serving.", spread: { otherNutrients: [] } },
  saved_meals: { note: "Meals saved to log again. The figures are in saved_meal_items.csv.", children: { items: { file: "saved_meal_items", parent: "saved_meal_id" } } },
  saved_meal_items: { note: "One line per food of a saved meal, for one serving.", spread: { nutrients: nutrientKeys, ...itemSpread } },
  planned_meals: {
    note: "Meals put on the meal plan ahead of time. A plan counts in no total until it is logged; status \"logged\" names the meal it became. Plans go a week after their date. The figures are in planned_meal_items.csv.",
    children: { items: { file: "planned_meal_items", parent: "planned_meal_id" } },
  },
  planned_meal_items: { note: "One line per food of a planned meal, with the figures it will be logged with.", spread: { nutrients: nutrientKeys, ...itemSpread } },
  nutrition_goals: { note: "Your daily nutrition targets and limits and your target weight, with the date each set applies from." },
  meal_imports: { note: "Food diaries imported from other apps: which app, when, and how many meals.", children: { mealIds: { file: "meal_import_meals", parent: "meal_import_id", value: "meal_id" } } },
  meal_import_meals: { note: "Which meals each import wrote, one line per meal." },
  strength_exercises: { note: "Exercises of strength workouts, in order. Sets are in strength_sets.csv.", children: { sets: { file: "strength_sets", parent: "exercise_id" } } },
  strength_sets: { note: "One line per set: repetitions, weight and the like." },
  strength_sessions: { note: "Strength workouts done in the Supabody app: the exercises and sets as planned and as logged (as JSON text), and the activity each became." },
  lifter_maxes: { note: "Your one-rep maxes per exercise, with the date each applies from and the training max as a percent of it." },
  program_enrollments: { note: "Strength programs you started: which program, from when, on which weekdays (1 = Monday), and whether it is still running." },
  workout_best_efforts: { note: "Best power and pace over fixed durations, computed per workout (as JSON text)." },
  goals: { note: "Target events and other training goals." },
  training_plans: { note: "Training plans with their dates." },
  workout_templates: { note: "Structured workouts. Their parts are in workout_template_blocks.csv.", children: { blocks: { file: "workout_template_blocks", parent: "template_id" } } },
  workout_template_blocks: { note: "Blocks of a structured workout (for example a repeated interval set). Steps are in workout_template_steps.csv.", children: { steps: { file: "workout_template_steps", parent: "block" } } },
  workout_template_steps: { note: "Single steps of a block: duration and target." },
  planned_workouts: { note: "Workouts on the calendar, with the completed workout each was matched to." },
  planned_workout_pushes: { note: "Planned workouts sent to a connected service's calendar." },
  workout_push_settings: { note: "Whether planned workouts are sent to a connected service." },
  assistant_check_ins: { note: "When each assistant last asked for news." },
  apple_health_sync: { note: "The Apple Health link from your phone, without its secret." },
  apple_health_sent_days: { note: "What the phone sent for each of the last days." },
  workouts: {
    note: "One line per workout with its summary figures. Laps are in workout_laps.csv and the recording in workout_streams.csv.",
    children: { laps: { file: "workout_laps", parent: "workout_id" } },
  },
  workout_laps: { note: "Laps of workouts, in order." },
  workout_streams: { note: "The recording of each workout, one line per sample: seconds since the start and every channel recorded (heart rate, power, speed, position and so on). An empty cell is a missing reading." },
  sleep: { note: "One line per night, with stage durations where the source gives them." },
  menstrual_cycles: { note: "Cycle records from a connected service: start date and lengths." },
  daily_values: { note: "Values that belong to a whole day (steps, resting heart rate and so on), one line per day, metric and source." },
  samples: { note: "Single readings with their time (weight, heart rate variability, measurements and so on), one line per reading." },
};

/** Short descriptions for the README's list of files; also what the export_data tool tells an assistant. */
export const EXPORT_FILE_NOTES: Record<string, string> = Object.fromEntries(
  ["food_diary", "meals", "meal_items", "water", "saved_meals", "custom_foods", "nutrition_goals", "workouts", "workout_streams", "sleep", "daily_values", "samples", "profile", "consent_history", "assistant_changes"].map((file) => [
    `${file}.csv`,
    TABLES[file]!.note,
  ]),
);

const unitName = (unit: string) => (unit === "µg" ? "micrograms" : unit === "mg" ? "milligrams" : unit === "g" ? "grams" : unit === "kcal" ? "kilocalories" : unit);

/** What a column holds, wherever it appears. Looked up by exact name first, then by the patterns below. */
const COLUMNS: Record<string, string> = {
  id: "The record's id. Other files refer to it.",
  user_id: "Your account id.",
  created_at: "When the record was created (UTC).",
  updated_at: "When the record was last changed (UTC).",
  deleted_at: "When the record was deleted; empty when it was not. Deleted records are kept so a deletion can be undone.",
  start_at: "When it started, as a UTC instant. Add utc_offset_seconds for the local time.",
  end_at: "When it ended, as a UTC instant. For a meal or a drink the same as start_at.",
  utc_offset_seconds: "Seconds east of UTC that applied locally at that moment; empty when the source did not say.",
  time_zone: "The time zone of the record (IANA name, such as Europe/Berlin), where known.",
  local_date: "The calendar day the record belongs to in your local time.",
  date: "The local calendar day (YYYY-MM-DD).",
  time: "The local time of day (HH:MM:SS).",
  data_source_id: "The source of the record: an id in data_sources.csv.",
  data_source: "The source of the record by name, such as Garmin Forerunner 965; the same as the label of that line in data_sources.csv.",
  label: "The source by name, as Supabody shows it: Garmin with the device model, or the service, file or assistant it came from.",
  external_id: "The source's own id for the record.",
  category: "What kind of record it is.",
  name: "Its name or title.",
  entry_method: "How it got here: device, file, manual or assistant.",
  duplicate_of: "Set when another source recorded the same thing and that record is shown instead.",
  edited_fields: "Fields changed through an assistant (a JSON list); later syncs leave these alone.",
  meal_id: "The meal the line belongs to: an id in meals.csv.",
  meal_type: "Which meal it was: breakfast, lunch, dinner and so on; \"other\" when not said.",
  meal_name: "The meal's title, when it has one.",
  note: "A free-text note.",
  itemised: "false when only totals for the whole meal were given; the meal then has one item holding them.",
  totals_only: "true when only totals for the whole meal were given; the line then holds the meal's totals.",
  saved_meal_id: "The saved meal it was logged from, if any.",
  position: "Order within its parent, starting at 0.",
  item_name: "The food.",
  quantity: "How much was eaten, in the unit beside it; empty when not recorded.",
  unit: "Unit of the quantity: g, ml, serving, or a household measure.",
  food_source: "The food database the item came from: open_food_facts, usda or user_food; empty for figures entered directly.",
  food_id: "The food's id in that database.",
  barcode: "The product's barcode, when known.",
  volume_ml: "Volume in millilitres.",
  metric: "What was measured, by Supabody's code for it.",
  value: "The value, in the metric's unit.",
  recorded_at: "When the reading was taken (UTC).",
  effective_from: "The local date from which this setting applies.",
  before: "The state before the change, as JSON text.",
  after: "The state after the change, as JSON text.",
  undone_at: "When the change was undone; empty when it was not.",
  tool: "The assistant tool that made the change.",
  actor: "The assistant application that made the change.",
  sample: "Number of the sample within the workout's recording, starting at 0.",
  elapsed_s: "Seconds since the start of the workout.",
  workout_id: "The workout the line belongs to: an id in workouts.csv.",
  key: "Name of the entry.",
  app: "The app a diary was imported from.",
  meals: "How many meals it wrote.",
  provider_state: "The connected service's own marker for a record it may still revise.",
  revision: "How many times the record was written; 1 when it never changed.",
  raw_payload_id: "The received file or data it was read from: an id in received_payloads.csv.",
  meal_import_id: "The import: an id in meal_imports.csv.",
  heart_rate: "Heart rate in beats per minute.",
  power: "Power in watts.",
  speed: "Speed in metres per second.",
  cadence: "Cadence in revolutions or steps per minute.",
  altitude: "Altitude in metres.",
  distance: "Distance since the start in metres.",
  lat: "Latitude in degrees.",
  lng: "Longitude in degrees.",
  temperature: "Temperature in degrees Celsius.",
  index: "Its number within the workout, in order.",
  planned_date: "The local date the meal is planned for.",
  planned_time: "The local time (HH:MM) the meal is planned for; empty for sometime that day.",
  logged_event_id: "The meal the plan was logged as: an id in meals.csv. Empty while it is only planned.",
  idempotency_key: "A key the assistant sent so a repeated call would not plan the same meals twice.",
};
for (const nutrient of HEADLINE_NUTRIENTS) {
  COLUMNS[snake(nutrient.key)] = `${nutrient.label} in ${unitName(nutrient.unit)}. Empty = not recorded; 0 = none.`;
  COLUMNS[`${snake(nutrient.key)}_source`] = `Where the ${nutrient.label.toLowerCase()} figure came from (see "Where a figure came from").`;
  COLUMNS[`nutrient_sources_${snake(nutrient.key)}`] = COLUMNS[`${snake(nutrient.key)}_source`]!;
  COLUMNS[`nutrients_${snake(nutrient.key)}`] = COLUMNS[snake(nutrient.key)]!;
}
for (const nutrient of OTHER_NUTRIENTS) {
  COLUMNS[`other_nutrients_${nutrient.code}`] = `${nutrient.label} in ${unitName(nutrient.unit)}; empty when not recorded.`;
  COLUMNS[`${nutrient.code}_${nutrient.unit === "µg" ? "ug" : nutrient.unit}`] = COLUMNS[`other_nutrients_${nutrient.code}`]!;
}

export const columnNote = (column: string): string | null => COLUMNS[column] ?? (column.endsWith("_id") ? "Refers to a record in another file." : column.endsWith("_at") ? "A UTC instant." : null);

const SOURCE_MEANINGS: Partial<Record<(typeof NUTRIENT_SOURCES)[number], string>> = {
  label: "read off the pack's nutrition label",
  open_food_facts: "from Open Food Facts, the barcode database",
  usda: "from USDA FoodData Central",
  user_food: "from a food you defined yourself",
  user: "a number you stated",
  estimate: "an estimate by your assistant",
  saved_meal: "copied from a saved meal that recorded no source",
};

export interface WrittenFile {
  name: string;
  /** The table's name: the file name without part number and ".csv". */
  table: string;
  rows: number;
  columns: string[];
}

/** README.txt: what the archive is, the rules all files share, then every file with its columns. Lines are CRLF so it reads in any editor. */
export function buildReadme(options: { exportedAt: string; files: WrittenFile[]; partRows: number; partBytes?: number }): string {
  const megabytes = options.partBytes === undefined ? null : Math.max(1, Math.round(options.partBytes / 1024 ** 2));
  const lines: string[] = [
    "Supabody data export",
    "====================",
    "",
    `Made on ${options.exportedAt} (UTC).`,
    "",
    "This archive holds everything Supabody stores about you, as one CSV file per kind of",
    "record. It has the same content as the JSON export; only the form differs.",
    "",
    "Reading the files",
    "-----------------",
    "- Text is UTF-8, cells are separated by commas, and the first line names the columns.",
    "- An empty cell means \"not recorded\". It never means zero; a zero is written as 0.",
    "- Units are in the column names: _kcal, _g, _mg, _ug (micrograms), _ml, _kg, _s (seconds), _m (metres).",
    "- Instants (columns ending in _at) are in UTC, written like 2026-12-02T07:30:00.000Z. Where a",
    "  record has utc_offset_seconds, add it to get the local time; local_date is the calendar",
    "  day the record belongs to in your local time.",
    "- A kind of record you have none of has no file.",
    "- Columns ending in _id refer to the id column of another file.",
    "- Some cells hold JSON text (lists and nested records that do not fit a table).",
    "- Text that starts with =, +, - or @ has an apostrophe put in front, so that a spreadsheet",
    "  program does not run it as a formula. Numbers are left as they are.",
    `- A file with more than ${options.partRows} lines${megabytes === null ? "" : ` or about ${megabytes} MB of text`} is split into parts: name.csv, name-2.csv, name-3.csv,`,
    "  each with the header line, so every part opens in a spreadsheet program.",
    "",
    "Where a figure came from",
    "------------------------",
    "Nutrient figures are estimates, not measurements. Every figure of a food has a source",
    "column beside it (in meal_items.csv: nutrient_sources_<nutrient>; in food_diary.csv:",
    "<nutrient>_source):",
    ...NUTRIENT_SOURCES.map((source) => `- ${source}: ${SOURCE_MEANINGS[source] ?? NUTRIENT_SOURCE_LABELS[source]}`),
    "An empty source beside a figure means the source was not recorded.",
    "Items with food_source open_food_facts use data from Open Food Facts (openfoodfacts.org),",
    "available under the Open Database License.",
    "Alcohol figures are included whether or not alcohol tracking is switched on in your profile.",
    "",
    "Not in this archive",
    "-------------------",
    "- Keys, tokens and other secrets of your connections and sign-in.",
    "- The content of files you uploaded (they are listed in received_payloads.csv); what was",
    "  read from them is in the workout files.",
    "",
    "Files",
    "-----",
  ];
  const tables = new Map<string, WrittenFile[]>();
  for (const file of options.files) tables.set(file.table, [...(tables.get(file.table) ?? []), file]);
  for (const [table, parts] of tables) {
    const rows = parts.reduce((sum, part) => sum + part.rows, 0);
    lines.push("", `${parts.map((part) => part.name).join(", ")}  (${rows} ${rows === 1 ? "line" : "lines"})`);
    lines.push(`  ${TABLES[table]?.note ?? "A section of the export."}`);
    for (const column of parts.at(-1)!.columns) {
      const note = columnNote(column);
      lines.push(note ? `  - ${column}: ${note}` : `  - ${column}`);
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}
