import { DurableObject, env } from "cloudflare:workers";
import { PLANS, type PlanId, isPlanId, periodOf, periodResetsAt } from "./plans";
import { type Tenant, tenantObjectName } from "./tenant";

/*
 * Step 20: ONE USAGE METER PER COMPANY.
 *
 * Every tool call asks "may this company spend N more units this month?" and,
 * if yes, counts them. That check must be EXACT: twenty calls arriving at the
 * same moment must not all see "49 used of 50" and all go through.
 *
 * Neon could count, but a row lock on every tool call is a lot of database
 * traffic for a counter, and Workers KV can be a minute out of date. A Durable
 * Object fits (as for the step 11 rate limit): there is ONE object per name,
 * every call for that name reaches that one object, and its read and write
 * below are not interleaved with another call's (no await on anything but its
 * own storage in between). So the twentieth parallel call really does see 50.
 *
 * The object is named from the COMPANY only (org:<orgId>), built from the
 * verified token by the tenant helper, never from tool input. So every member
 * of a company spends from the same allowance, and one company's usage can
 * never count against another's.
 *
 * It also keeps a copy of the company's plan, so the check needs one call, not
 * a database query. Neon (billing.company_plans) stays the source of truth: the
 * Stripe webhook writes Neon first and then copies the result here.
 */

export interface PlanState {
  plan: PlanId;
  /** Stripe's subscription status ("active", "canceled", ...), or "none" for a free company. */
  status: string;
  /** When Stripe created the event that set this plan (ISO). Older events are ignored. */
  changedAt: string;
}

export interface UsageSnapshot {
  plan: PlanId;
  status: string;
  period: string;
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
}

export type SpendResult = ({ ok: true } & UsageSnapshot) | ({ ok: false; needed: number } & UsageSnapshot);

const FREE: PlanState = { plan: "free", status: "none", changedAt: new Date(0).toISOString() };

export class UsageMeter extends DurableObject<Env> {
  private async planState(): Promise<PlanState> {
    const stored = await this.ctx.storage.get<PlanState>("plan");
    return stored && isPlanId(stored.plan) ? stored : FREE;
  }

  /** This month's count. A new month starts again from zero. */
  private async usedThisMonth(period: string): Promise<number> {
    const usage = await this.ctx.storage.get<{ period: string; used: number }>("usage");
    return usage?.period === period ? usage.used : 0;
  }

  private snapshotOf(state: PlanState, period: string, used: number): UsageSnapshot {
    const limit = PLANS[state.plan].monthlyUnits;
    return { plan: state.plan, status: state.status, period, used, limit, remaining: Math.max(0, limit - used), resetsAt: periodResetsAt(period) };
  }

  async snapshot(): Promise<UsageSnapshot> {
    const period = periodOf();
    return this.snapshotOf(await this.planState(), period, await this.usedThisMonth(period));
  }

  /**
   * Spends `units` if the month's allowance still has room, all or nothing.
   * Zero units only reads (get_my_plan, upgrade_plan).
   */
  async spend(units: number): Promise<SpendResult> {
    const period = periodOf();
    const state = await this.planState();
    const used = await this.usedThisMonth(period);
    const limit = PLANS[state.plan].monthlyUnits;
    if (used + units > limit) return { ok: false, needed: units, ...this.snapshotOf(state, period, used) };
    if (units > 0) await this.ctx.storage.put("usage", { period, used: used + units });
    return { ok: true, ...this.snapshotOf(state, period, used + units) };
  }

  /**
   * Copies the plan from Neon. A copy older than the one held is ignored, so
   * two webhook deliveries finishing in the wrong order cannot undo a change.
   */
  async setPlan(next: PlanState): Promise<PlanState> {
    const current = await this.planState();
    if (Date.parse(next.changedAt) < Date.parse(current.changedAt)) return current;
    await this.ctx.storage.put("plan", next);
    return next;
  }
}

/** The company's meter. The name comes ONLY from the verified company. */
export function meterFor(tenant: Pick<Tenant, "orgId">) {
  return env.USAGE_METER.getByName(tenantObjectName({ orgId: tenant.orgId, userId: "-" }, "company"));
}
