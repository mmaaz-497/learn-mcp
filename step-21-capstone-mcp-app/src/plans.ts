/*
 * Step 20: THE PLANS, AND WHAT EACH TOOL COSTS.
 *
 * What we charge for (book lesson 17.9): the work the server does for a
 * company, counted in "units". A plain tool call is 1 unit. Calls that cost us
 * more (Workers AI embeddings, a dashboard's several queries, a Workflow that
 * reads a whole year of orders) cost more units. Every company gets a monthly
 * allowance from its plan, so one heavy company can never run up a bill that
 * the others pay for.
 *
 * Rough costs behind the numbers (Cloudflare Workers Paid + Neon Launch):
 * 1 unit is well under a tenth of a cent, so even a Team company using all
 * 15,000 units costs a few dollars to serve (see NOTES.md, "Price"). The prices leave room for that,
 * for Stripe's fee and for support.
 *
 * Pure data and pure functions only, so the tests and the Durable Object use
 * exactly the same rules.
 */

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface Plan {
  id: PlanId;
  name: string;
  /** Monthly price in US dollars, shown to the user. Stripe holds the real price. */
  priceUsd: number;
  /** Units a company may use per calendar month (UTC). */
  monthlyUnits: number;
  /** Stripe's lookup key for the plan's monthly price (scripts/stripe-setup.ts creates it). Free has none. */
  stripeLookupKey: string | null;
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceUsd: 0, monthlyUnits: 100, stripeLookupKey: null },
  pro: { id: "pro", name: "Pro", priceUsd: 39, monthlyUnits: 3_000, stripeLookupKey: "inventory_pro_monthly" },
  team: { id: "team", name: "Team", priceUsd: 129, monthlyUnits: 15_000, stripeLookupKey: "inventory_team_monthly" },
};

/** Higher means more. Used to tell an upgrade from a downgrade or a cancellation. */
export function planRank(plan: PlanId): number {
  return PLAN_IDS.indexOf(plan);
}

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/**
 * What one call costs before the tool runs. Every tool not listed costs 1.
 */
export const TOOL_UNITS: Record<string, number> = {
  // Never charged: the user must always be able to see their plan and upgrade,
  // even (especially) when the month's units are used up.
  get_my_plan: 0,
  upgrade_plan: 0,
  // Five queries in one call.
  show_inventory_dashboard: 2,
  // Reads every low product and the settings.
  open_reorder_form: 2,
};

export function toolUnits(tool: string): number {
  return TOOL_UNITS[tool] ?? 1;
}

/** A single action that uses this share of the monthly allowance or more is confirmed with the user first. */
export const CONFIRM_SHARE = 0.1;

/** The calendar month a usage count belongs to, in UTC: "2026-12". */
export function periodOf(at: Date = new Date()): string {
  return at.toISOString().slice(0, 7);
}

/** The first moment of the next month, when the count starts again. */
export function periodResetsAt(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 1)).toISOString();
}
