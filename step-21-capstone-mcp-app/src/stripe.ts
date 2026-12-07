import { env } from "cloudflare:workers";
import { type Sql, forTenant, sqlFor } from "./db";
import { PLANS, type PlanId, isPlanId } from "./plans";
import type { Tenant } from "./tenant";
import { type PlanState, meterFor } from "./usage-meter";

/*
 * Step 20: STRIPE, IN TEST MODE.
 *
 * Payment never happens in the chat or in a widget (book lesson 20.15). The
 * server creates a Stripe Checkout session for the signed-in company and hands
 * the user a link to Stripe's own page. The card goes to Stripe, never to us,
 * the model or the host.
 *
 * Then Stripe tells the server what happened, by webhook. The plan changes
 * ONLY there, never because the model or the user says "I paid". The webhook:
 *   1. verifies Stripe's signature over the exact bytes it received;
 *   2. finds the company from OUR record (the Checkout session we created, or
 *      the subscription stored when it completed), never from the event's
 *      metadata, which anyone who can create a session could fill in;
 *   3. applies each event once (its id is stored), and ignores an event that
 *      is older than the change already applied;
 *   4. copies the resulting plan to the company's usage meter.
 *
 * No Stripe library: two REST calls and one HMAC check are short enough to read.
 */

const STRIPE_API = "https://api.stripe.com/v1";

/** How old a signed webhook may be before it is refused, so a captured one cannot be replayed later. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Test mode only in this bootcamp: a live key is refused before any call is made. */
function stripeKey(): string {
  const key = env.STRIPE_SECRET_KEY ?? "";
  if (!key.startsWith("sk_test_")) throw new BillingNotReady("STRIPE_SECRET_KEY is missing or is not a test-mode key.");
  return key;
}

/** Billing is not configured on this deployment. The tools say so instead of failing oddly. */
export class BillingNotReady extends Error {}

async function stripe<T>(method: "GET" | "POST" | "DELETE", path: string, form?: Record<string, string>): Promise<T> {
  const response = await fetch(`${STRIPE_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${stripeKey()}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const body = (await response.json()) as T & { error?: { message?: string } };
  // Stripe's message names the field that was wrong, never our key.
  if (!response.ok) throw new Error(`Stripe ${method} ${path} failed (${response.status}): ${body.error?.message ?? "no message"}`);
  return body;
}

/** The business database, where billing lives too (migration 0002). */
export function billingSql(): Sql {
  return sqlFor();
}

// ---------------------------------------------------------------------------
// Checkout: created on the server, for the signed-in company
// ---------------------------------------------------------------------------

export interface Checkout {
  sessionId: string;
  url: string;
  plan: PlanId;
}

/**
 * Creates a Checkout session for this company and records it against the
 * company BEFORE the link is handed out, so the webhook can find it. Only an
 * owner or admin may do this; the guard checks it first and this checks again.
 */
export async function createCheckout(tenant: Tenant, plan: Exclude<PlanId, "free">): Promise<Checkout> {
  if (tenant.role !== "admin") throw new Error("Only a company owner or admin can change the plan.");
  const lookupKey = PLANS[plan].stripeLookupKey!;
  const prices = await stripe<{ data: { id: string }[] }>("GET", `/prices?active=true&lookup_keys[]=${encodeURIComponent(lookupKey)}`);
  const price = prices.data[0]?.id;
  if (!price) throw new BillingNotReady(`No Stripe price has the lookup key ${lookupKey}. Run npm run stripe:setup.`);

  const base = env.BETTER_AUTH_URL;
  const session = await stripe<{ id: string; url: string }>("POST", "/checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${base}/billing/done?result=paid`,
    cancel_url: `${base}/billing/done?result=cancelled`,
    // For a person reading Stripe's dashboard only. The webhook never trusts it.
    client_reference_id: tenant.orgId,
  });

  const sql = billingSql();
  try {
    await forTenant(sql, tenant.orgId, (tx) => tx`
      INSERT INTO billing.checkout_sessions (session_id, org_id, plan, created_by)
      VALUES (${session.id}, ${tenant.orgId}, ${plan}, ${tenant.userId})`);
  } finally {
    await sql.end();
  }
  return { sessionId: session.id, url: session.url, plan };
}

// ---------------------------------------------------------------------------
// The webhook: signature first
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stripe's own scheme: HMAC-SHA256 of "<timestamp>.<raw body>" with the endpoint's whsec_ secret. */
export async function signPayload(payload: string, timestamp: number, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`)));
}

/** Compares in constant time, so a signature cannot be guessed one character at a time. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when the Stripe-Signature header is valid for these exact bytes and recent enough. */
export async function verifySignature(payload: string, header: string | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await signPayload(payload, timestamp, secret);
  return signatures.some((s) => sameHex(s, expected));
}

// ---------------------------------------------------------------------------
// The webhook: applying an event
// ---------------------------------------------------------------------------

/** The parts of a Stripe event this server reads. */
export interface StripeEvent {
  id: string;
  type: string;
  /** Unix seconds, set by Stripe when the event happened. */
  created: number;
  data: { object: Record<string, unknown> };
}

export type EventOutcome = "applied" | "duplicate" | "stale" | "ignored";

/** Subscription statuses that mean the company no longer pays. */
const ENDED = new Set(["canceled", "unpaid", "incomplete_expired"]);

/**
 * Finds the company an event is about, from our own records only. The
 * webhook_lookup policies (migration 0015) let this transaction see exactly
 * one row: the one whose Stripe id the signed event names.
 */
async function companyFor(sql: Sql, event: StripeEvent): Promise<{ orgId: string; plan: PlanId | null } | null> {
  const object = event.data.object;
  const id = typeof object.id === "string" ? object.id : null;
  if (!id) return null;
  return sql.begin(async (tx) => {
    if (event.type === "checkout.session.completed") {
      await tx`SELECT set_config('app.checkout_session', ${id}, true)`;
      const [row] = (await tx`SELECT org_id, plan FROM billing.checkout_sessions WHERE session_id = ${id}`) as unknown as { org_id: string; plan: string }[];
      return row && isPlanId(row.plan) ? { orgId: row.org_id, plan: row.plan } : null;
    }
    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      await tx`SELECT set_config('app.stripe_subscription', ${id}, true)`;
      const [row] = (await tx`SELECT org_id FROM billing.company_plans WHERE stripe_subscription_id = ${id}`) as unknown as { org_id: string }[];
      return row ? { orgId: row.org_id, plan: null } : null;
    }
    return null;
  }) as Promise<{ orgId: string; plan: PlanId | null } | null>;
}

/**
 * Applies one VERIFIED event. Exported for the tests, which hand it events
 * directly (signing is tested on its own). Returns what happened, and the
 * company's plan afterwards when there is one.
 */
export async function applyStripeEvent(sql: Sql, event: StripeEvent): Promise<{ outcome: EventOutcome; orgId?: string; state?: PlanState }> {
  const found = await companyFor(sql, event);
  if (!found) return { outcome: "ignored" };
  const { orgId } = found;
  const createdAt = new Date(event.created * 1000).toISOString();
  const object = event.data.object;

  const result = await forTenant(sql, orgId, async (tx) => {
    // Lock the company's plan row (if any) so two events for one company are applied one after the other.
    const [current] = (await tx`
      SELECT plan, status, last_event_at, stripe_subscription_id FROM billing.company_plans
       WHERE org_id = ${orgId} FOR UPDATE`) as unknown as { plan: PlanId; status: string; last_event_at: Date; stripe_subscription_id: string | null }[];
    const stale = current !== undefined && current.last_event_at.getTime() > event.created * 1000;

    // Once only: the event id is the primary key. A second delivery stops here.
    const inserted = await tx`
      INSERT INTO billing.stripe_events (event_id, org_id, type, event_created, outcome)
      VALUES (${event.id}, ${orgId}, ${event.type}, ${createdAt}, ${stale ? "stale" : "applied"})
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id`;
    const currentState = (): PlanState | undefined =>
      current ? { plan: current.plan, status: current.status, changedAt: current.last_event_at.toISOString() } : undefined;
    if (inserted.length === 0) return { outcome: "duplicate" as const, state: currentState(), replaced: null };
    if (stale) return { outcome: "stale" as const, state: currentState(), replaced: null };

    let next: PlanState;
    let replaced: string | null = null;
    if (event.type === "checkout.session.completed") {
      // The plan comes from OUR record of the session, not from the event.
      const subscription = typeof object.subscription === "string" ? object.subscription : null;
      const customer = typeof object.customer === "string" ? object.customer : null;
      next = { plan: found.plan!, status: "active", changedAt: createdAt };
      // An upgrade from Pro to Team starts a new subscription; the old one is cancelled below.
      if (current?.stripe_subscription_id && current.stripe_subscription_id !== subscription) replaced = current.stripe_subscription_id;
      await tx`
        INSERT INTO billing.company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_at)
        VALUES (${orgId}, ${next.plan}, ${next.status}, ${customer}, ${subscription}, ${createdAt})
        ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = EXCLUDED.status,
          stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
          last_event_at = EXCLUDED.last_event_at, updated_at = now()`;
      await tx`UPDATE billing.checkout_sessions SET completed_at = now() WHERE session_id = ${object.id as string} AND org_id = ${orgId}`;
    } else {
      // A subscription changed or ended. The row exists: companyFor found the company through it.
      const status = typeof object.status === "string" ? object.status : "canceled";
      const ended = event.type === "customer.subscription.deleted" || ENDED.has(status);
      next = { plan: ended ? "free" : current!.plan, status: ended ? "canceled" : status, changedAt: createdAt };
      await tx`
        UPDATE billing.company_plans SET plan = ${next.plan}, status = ${next.status}, last_event_at = ${createdAt}, updated_at = now()
         WHERE org_id = ${orgId}`;
    }
    return { outcome: "applied" as const, state: next, replaced };
  });

  // Neon is updated; now the copy in the meter. Done for a duplicate too, so a
  // delivery whose copy failed last time is repaired by Stripe's retry.
  if (result.state) await meterFor({ orgId }).setPlan(result.state);
  if (result.replaced) {
    await stripe("DELETE", `/subscriptions/${encodeURIComponent(result.replaced)}`).catch((error) =>
      console.error(JSON.stringify({ event: "billing.old_subscription_cancel_failed", orgId, error: String(error) })),
    );
  }
  return { outcome: result.outcome, orgId, state: result.state };
}

/** POST /stripe/webhook. Always answers quickly; Stripe retries anything but a 2xx. */
export async function handleStripeWebhook(request: Request): Promise<Response> {
  const payload = await request.text();
  const valid = await verifySignature(payload, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET ?? "");
  if (!valid) return Response.json({ error: "invalid signature" }, { status: 400 });

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (event.data?.object && (event as { livemode?: boolean }).livemode === true) {
    // Test mode only: a live event is acknowledged and ignored.
    return Response.json({ received: true, outcome: "ignored" });
  }

  const sql = billingSql();
  try {
    const { outcome, orgId } = await applyStripeEvent(sql, event);
    console.log(JSON.stringify({ event: "billing.webhook", orgId: orgId ?? null, type: event.type, stripeEventId: event.id, outcome }));
    return Response.json({ received: true, outcome });
  } catch (error) {
    // A 500 makes Stripe retry later, which is what we want for a database hiccup.
    console.error(JSON.stringify({ event: "billing.webhook_failed", type: event.type, stripeEventId: event.id, error: String(error) }));
    return Response.json({ error: "temporary failure" }, { status: 500 });
  } finally {
    await sql.end();
  }
}

/** The page Stripe sends the user back to. It changes nothing: only the webhook does. */
export function billingDonePage(request: Request): Response {
  const paid = new URL(request.url).searchParams.get("result") === "paid";
  const message = paid
    ? "Thank you. Stripe is confirming your payment; your plan changes within a minute. Go back to the chat and ask for your plan."
    : "Checkout was cancelled and nothing was charged. Your plan has not changed.";
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stockroom billing</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style></head>` +
      `<body><h1>Stockroom</h1><p>${message}</p><p>You can close this tab.</p></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}
