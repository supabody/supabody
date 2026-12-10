import { z } from "zod";
import type { ProviderAdapter } from "../types.js";
import { healthEnvelopeSchema, planHealthDays } from "./map.js";

/** Kinds of payload this connection handles (raw_payloads.kind). */
export const HEALTH_DAYS_KIND = "health_days";
export const NUTRITION_SENT_KIND = "nutrition_sent";

/** What is kept when a Shortcut run finished writing nutrition totals into Apple Health: counts only. */
export const nutritionSentSchema = z.object({ receivedAt: z.iso.datetime(), days: z.number().int().min(1), through: z.string() });

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * Apple Health through an iPhone Shortcut the user builds. There is nothing to pull:
 * the Shortcut calls Supabody with a sync token (src/api/apple-health.ts), and what it
 * sends is handled here like a provider push. The full integration comes with the
 * mobile app; this route needs no app.
 */
export const appleHealthAdapter: ProviderAdapter = {
  id: "apple_health",
  name: "Apple Health",
  description: "Daily totals from Apple Health on your iPhone, sent by a Shortcut you set up: active energy, steps, weight and a few more. Optionally writes your nutrition totals into Apple Health.",

  methods: () => [{ mode: "personal", kind: "sync_token" }],

  // The connection holds no key of ours to check: the Shortcut proves itself with the sync token.
  connectPersonal: () => Promise.resolve({ credentials: {}, externalUserId: null }),

  polls: () => false,
  // The Shortcut's day totals leave out what the user does not allow before they are stored (see api/apple-health.ts).
  rawKinds: { [HEALTH_DAYS_KIND]: ["health_metrics", "body"], [NUTRITION_SENT_KIND]: ["nutrition"] },
  sync: () => Promise.resolve({ more: false }),

  async handlePush(session, _config, push) {
    if (push.kind === NUTRITION_SENT_KIND) {
      const sent = z.array(nutritionSentSchema).parse(push.items);
      const days = sent.reduce((sum, item) => sum + item.days, 0);
      return `Nutrition totals for ${plural(days, "day", "days")} were written to Apple Health.`;
    }
    if (push.kind !== HEALTH_DAYS_KIND) return;
    let values = 0;
    let withheld = 0;
    const days = new Set<string>();
    for (const envelope of z.array(healthEnvelopeSchema).parse(push.items)) {
      // The stored body already left out what the user did not allow; the writer checks again.
      const plan = planHealthDays(envelope.body, { now: new Date(envelope.receivedAt), profileTimeZone: envelope.timeZone, allows: () => true });
      if (plan.values.length) await session.ingest({ dailyValues: plan.values });
      values += plan.values.length;
      withheld += envelope.withheld;
      for (const value of plan.values) days.add(value.localDate);
    }
    const parts = [values ? `The Shortcut sent ${plural(days.size, "day", "days")}.` : "The Shortcut sent nothing that could be stored."];
    if (withheld) parts.push(`${plural(withheld, "value was", "values were")} not kept because that kind of data is switched off in Settings → Privacy and data.`);
    return parts.join(" ");
  },
};
