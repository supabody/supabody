/**
 * Text shared by every widget. Each widget keeps its own text in one table beside it
 * (`strings.ts`); both are plain data, so another language is another table.
 * English only for now.
 */
export const common = {
  loading: "Loading…",
  noHost: "This view opens inside an AI assistant, with the result of a Dynadash tool.",
  cancelled: "The request was cancelled, so there is nothing to show.",
  toolFailed: "The tool did not return a result, so there is nothing to show.",
  cannotShow: "This result cannot be shown here. The assistant has the figures as text.",
  notRecorded: "not recorded",
  atLeast: "at least",
  showDetails: "Show details",
  hideDetails: "Hide details",
  showTable: "Show as table",
  hideTable: "Hide table",
  estimates: "Figures are estimates.",
  settings: "Widgets can be switched off in your Dynadash profile, or by asking your assistant.",
  updating: "Updating…",
  reloadFailed: "Could not load that view. Ask your assistant for it instead.",
  goal: "goal",
  target: "Target",
  limit: "Limit",
  budget: "Budget",
  perDay: "per day",
  day: "Day",
  days: "days",
  of: "of",
  today: "Today",
  chartKeys: "Use the left and right arrow keys to read single values.",
  nutrients: {
    energyKcal: "Energy",
    proteinG: "Protein",
    carbsG: "Carbohydrate",
    fatG: "Fat",
    fibreG: "Fibre",
    sugarG: "Sugar",
    addedSugarG: "Added sugar",
    saturatedFatG: "Saturated fat",
    transFatG: "Trans fat",
    sodiumMg: "Sodium",
    caffeineMg: "Caffeine",
    alcoholG: "Alcohol",
    waterMl: "Water",
  } as Record<string, string>,
  units: { energyKcal: "kcal", sodiumMg: "mg", caffeineMg: "mg", waterMl: "ml" } as Record<string, string>,
  mealTypes: {
    breakfast: "Breakfast",
    second_breakfast: "Second breakfast",
    lunch: "Lunch",
    afternoon_snack: "Afternoon snack",
    dinner: "Dinner",
    supper: "Supper",
    pre_workout: "Before training",
    post_workout: "After training",
    snack: "Snack",
    drink: "Drink",
    other: "Meal",
  } as Record<string, string>,
  /** How a day stands against one goal. Descriptions of where the figure is; `{n}` is an amount with its unit. */
  status: {
    reached: "Target reached",
    to_go: "{n} to go",
    under: "Under the limit",
    near: "Close to the limit",
    over: "{n} over the limit",
    budgetUnder: "{n} left",
    budgetOver: "{n} over the budget",
    budgetNear: "{n} left",
    not_recorded: "Not recorded",
    unknown: "Some items have no figure",
  },
};

/** The order nutrients are listed in. A nutrient the result does not carry (alcohol while tracking is off, for one) is simply not listed. */
export const NUTRIENT_ORDER = ["energyKcal", "proteinG", "carbsG", "fatG", "fibreG", "sugarG", "addedSugarG", "saturatedFatG", "transFatG", "sodiumMg", "caffeineMg", "alcoholG", "waterMl"] as const;

export const fill = (template: string, values: Record<string, string | number>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));
