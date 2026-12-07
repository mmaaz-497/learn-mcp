import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ConfirmContext, checkState, confirmFirst, declaresUrlElicitation, mintState } from "./confirm";
import { CONFIRM_SHARE, PLANS, PLAN_IDS, type PlanId, planRank } from "./plans";
import { BillingNotReady, createCheckout } from "./stripe";
import type { Tenant } from "./tenant";
import { toolError } from "./tool-result";
import { type UsageSnapshot, meterFor } from "./usage-meter";
import { WIDGET_URIS } from "./widgets";

/*
 * Step 20: WHAT THE USER SEES OF BILLING.
 *
 * - get_my_plan: the plan, this month's usage and the plans on offer, with a
 *   small widget. The widget holds no checkout and no link to one: upgrading
 *   is a request in the chat, which reaches upgrade_plan through the model.
 * - upgrade_plan: owners and admins only. It creates a Stripe Checkout session
 *   for the company and sends the user to Stripe's own page, through a
 *   URL-mode elicitation when the client supports it, or as a plain link the
 *   model passes on. Card details never enter the chat or a form of ours.
 * - spendUnits / limitReached: what a tool returns when the month's units do
 *   not cover a call, and the confirmation before a large one.
 */

const fmt = new Intl.NumberFormat("en-US");

/** The plan one step up, which is what a limit message offers. Team is the top. */
function nextPlan(plan: PlanId): Exclude<PlanId, "free"> | null {
  const next = PLAN_IDS[planRank(plan) + 1];
  return next && next !== "free" ? next : null;
}

/**
 * The reply when the month's units do not cover a call. Recoverable: nothing
 * was done, and it says exactly how to go on. An owner or admin gets a fresh
 * Checkout link straight away (it opens Stripe, outside the chat); a member is
 * told to ask one.
 */
export async function limitReached(tenant: Tenant, snapshot: UsageSnapshot, needed: number, what: string) {
  const head =
    `Usage limit reached: ${what} needs ${fmt.format(needed)} unit(s), and ${fmt.format(snapshot.remaining)} of the ` +
    `${PLANS[snapshot.plan].name} plan's ${fmt.format(snapshot.limit)} monthly units are left ` +
    `(the count restarts on ${snapshot.resetsAt.slice(0, 10)}). Nothing was done.`;
  const upgrade = nextPlan(snapshot.plan);
  if (!upgrade) return toolError(`${head} This is the largest plan; contact Stockroom support for more.`);
  const offer = `${PLANS[upgrade].name} gives ${fmt.format(PLANS[upgrade].monthlyUnits)} units a month for $${PLANS[upgrade].priceUsd}.`;
  if (tenant.role !== "admin") {
    return toolError(`${head} ${offer} Only a company owner or admin can upgrade: tell the user to ask one.`);
  }
  try {
    const checkout = await createCheckout(tenant, upgrade);
    return toolError(
      `${head} ${offer} To upgrade, the user opens this Stripe Checkout link (Stripe's own page, outside the chat): ${checkout.url} ` +
        "Give them the link as it is. Never ask for card details in the chat. The plan changes once Stripe confirms the payment; then call get_my_plan.",
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "billing.checkout_failed", orgId: tenant.orgId, requestId: tenant.requestId, error: String(error) }));
    return toolError(`${head} ${offer} To upgrade, call upgrade_plan with plan "${upgrade}".`);
  }
}

/**
 * For a tool whose cost depends on its arguments (a report costs per month).
 * Call it after the tool's own cheap checks and right before the work starts.
 * Returns null when the units are spent and the tool may go on, or a result to
 * return instead: the limit message, or (for a large share of the month's
 * units) the step 16 confirmation, which round-trips through the client.
 */
export async function spendUnits(
  ctx: ConfirmContext,
  tenant: Tenant,
  request: { tool: string; args: Record<string, unknown>; units: number; what: string },
) {
  const meter = meterFor(tenant);
  const before = await meter.snapshot();
  if (request.units > before.remaining) return limitReached(tenant, before, request.units, request.what);

  if (request.units >= before.limit * CONFIRM_SHARE) {
    const share = Math.round((request.units / before.limit) * 100);
    const gate = await confirmFirst(ctx, tenant, {
      tool: request.tool,
      args: request.args,
      kind: "cost",
      summary:
        `${request.what} uses ${fmt.format(request.units)} of your ${fmt.format(before.limit)} monthly units (${share}%), ` +
        `leaving ${fmt.format(before.remaining - request.units)} until ${before.resetsAt.slice(0, 10)}.`,
      typeToConfirm: "YES",
    });
    if (gate) return gate;
  }

  // The meter checks again, all or nothing: another call may have spent units since the snapshot.
  const spent = await meter.spend(request.units);
  return spent.ok ? null : limitReached(tenant, spent, request.units, request.what);
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const planOutput = z.object({
  plan: z.enum(PLAN_IDS),
  planName: z.string(),
  status: z.string(),
  period: z.string(),
  used: z.number(),
  limit: z.number(),
  remaining: z.number(),
  resetsAt: z.string(),
  canUpgrade: z.boolean(),
  plans: z.array(z.object({ id: z.enum(PLAN_IDS), name: z.string(), priceUsd: z.number(), monthlyUnits: z.number(), current: z.boolean() })),
});

const upgradeInput = z.object({
  plan: z
    .enum(["pro", "team"])
    .describe(
      `The plan to move to: pro (${PLANS.pro.monthlyUnits} units a month, $${PLANS.pro.priceUsd}) or team (${PLANS.team.monthlyUnits} units a month, $${PLANS.team.priceUsd}).`,
    ),
});

export function registerBillingTools(server: McpServer, tenant: Tenant): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.planUsage } },
      title: "Show my plan and usage",
      description:
        "Show the company's Stockroom plan (Free, Pro or Team), how many of this month's units it has used and how many " +
        "are left, when the count restarts, and the plans on offer. Use it when the user asks about their plan, usage, " +
        "limits or billing, after a usage-limit message, and after an upgrade to check that it went through. It never " +
        "uses units. To change the plan, use upgrade_plan.",
      inputSchema: z.object({}),
      outputSchema: planOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const s = await meterFor(tenant).snapshot();
      const result = {
        ...s,
        planName: PLANS[s.plan].name,
        canUpgrade: tenant.role === "admin" && nextPlan(s.plan) !== null,
        plans: PLAN_IDS.map((id) => ({ id, name: PLANS[id].name, priceUsd: PLANS[id].priceUsd, monthlyUnits: PLANS[id].monthlyUnits, current: id === s.plan })),
      };
      const who = tenant.role === "admin" ? "You can upgrade with upgrade_plan." : "Only a company owner or admin can change the plan.";
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Plan: ${result.planName} (${s.status}). This month (${s.period}): ${fmt.format(s.used)} of ${fmt.format(s.limit)} units used, ` +
              `${fmt.format(s.remaining)} left, restarting on ${s.resetsAt.slice(0, 10)}. ${who}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the company's plan to Pro or Team. Only a company owner or admin can do this. It opens " +
        "Stripe Checkout, Stripe's own payment page, outside the chat: the client may open it for the user, or the result " +
        "gives a link to pass on exactly as it is. Never ask the user for card details in the chat. The plan changes only " +
        "when Stripe confirms the payment; afterwards call get_my_plan to check.",
      inputSchema: upgradeInput,
      outputSchema: z.object({ plan: z.enum(["pro", "team"]), checkoutUrl: z.string().optional(), opened: z.boolean().optional() }),
      // It changes nothing by itself (only the webhook changes the plan), but it reaches Stripe.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx) => {
      // The guard already refused non-admins; this is the second, independent check.
      if (tenant.role !== "admin") {
        return toolError("Forbidden (403): only a company owner or admin can change the plan. Ask one of them to upgrade.");
      }
      const args = { plan };

      // Round two of a URL-mode elicitation: the user has seen (and maybe opened) the link.
      if (ctx.mcpReq.requestState() !== undefined) {
        const refused = await checkState(ctx, tenant, "upgrade_plan", args);
        if (refused) return toolError(`${refused} Nothing was changed. Call upgrade_plan again for a new link.`);
        const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
        const opened = answer.kind === "elicit" && answer.action === "accept";
        return {
          content: [
            {
              type: "text" as const,
              text: opened
                ? "The user went to Stripe Checkout. The plan changes only when Stripe confirms the payment, usually within a minute; call get_my_plan to check."
                : "The user did not open Stripe Checkout. Nothing was charged and the plan has not changed.",
            },
          ],
          structuredContent: { plan, opened },
        };
      }

      const current = (await meterFor(tenant).snapshot()).plan;
      if (planRank(current) >= planRank(plan)) {
        return toolError(`The company is already on ${PLANS[current].name}, which is the same as or more than ${PLANS[plan].name}. Nothing to upgrade.`);
      }

      let url: string;
      try {
        url = (await createCheckout(tenant, plan)).url;
      } catch (error) {
        console.error(JSON.stringify({ event: "billing.checkout_failed", orgId: tenant.orgId, requestId: tenant.requestId, error: String(error) }));
        return toolError(
          error instanceof BillingNotReady
            ? "Billing is not set up on this server yet, so the plan cannot be changed. Contact Stockroom support."
            : "Stripe could not start a checkout just now. Nothing was charged. Try again in a minute.",
        );
      }

      const message = `Upgrade to ${PLANS[plan].name}: ${fmt.format(PLANS[plan].monthlyUnits)} units a month for $${PLANS[plan].priceUsd}, paid on Stripe's own page.`;
      if (declaresUrlElicitation(ctx)) {
        return inputRequired({
          inputRequests: { checkout: inputRequired.elicitUrl({ message, url }) },
          requestState: await mintState(tenant, "upgrade_plan", args),
        });
      }
      // The fallback for clients without URL-mode elicitation: a plain link.
      return {
        content: [
          {
            type: "text" as const,
            text:
              `${message} Give the user this Stripe Checkout link exactly as it is: ${url} ` +
              "It opens outside the chat. Never ask for card details in the chat. The plan changes once Stripe confirms the payment; then call get_my_plan.",
          },
        ],
        structuredContent: { plan, checkoutUrl: url },
      };
    },
  );
}
