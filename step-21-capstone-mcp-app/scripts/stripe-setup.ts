/**
 * Sets up Stripe (TEST MODE ONLY) for this server, and can be run
 * again safely: it finds what already exists instead of creating it twice.
 *
 *   npm run stripe:setup
 *
 * 1. A product per paid plan (Pro, Team) with a monthly price, found again by
 *    its lookup key (src/plans.ts), so the Worker never needs a price id.
 * 2. A webhook endpoint at <production URL>/stripe/webhook for the three
 *    events the server handles.
 * 3. The two Wrangler secrets for production: STRIPE_SECRET_KEY and, when the
 *    endpoint is new, STRIPE_WEBHOOK_SECRET. Both are piped straight into
 *    `wrangler secret put`; neither is printed.
 *
 * Reads STRIPE_SECRET_KEY from .dev.vars (you paste it there yourself, from
 * the Stripe dashboard in test mode). A live key (sk_live_) is refused.
 */
import { spawnSync } from "node:child_process";
import { fromDevVars } from "./db-url.ts";

const key = fromDevVars("STRIPE_SECRET_KEY") ?? "";
if (!key.startsWith("sk_test_")) {
  console.error("Put your Stripe TEST secret key (sk_test_...) in .dev.vars as STRIPE_SECRET_KEY first. Live keys are refused.");
  process.exit(1);
}
const BASE = process.argv[2] ?? "https://learn-mcp-step-21.maaz-mcp.workers.dev";
const WEBHOOK_URL = `${BASE}/stripe/webhook`;
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

const PLANS = [
  { name: "Stockroom Inventory Pro", lookupKey: "inventory_pro_monthly", cents: 3900, units: 3000 },
  { name: "Stockroom Inventory Team", lookupKey: "inventory_team_monthly", cents: 12900, units: 15000 },
];

async function stripe<T>(method: string, path: string, form?: Record<string, string>): Promise<T> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const body = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${body.error?.message}`);
  return body;
}

function putSecret(name: string, value: string): void {
  // The value goes in on stdin, so it never appears in a command line or a log.
  const result = spawnSync("npx", ["wrangler", "secret", "put", name, "--env", "production"], { input: value, stdio: ["pipe", "inherit", "inherit"], shell: true });
  if (result.status !== 0) throw new Error(`wrangler secret put ${name} failed.`);
  console.log(`  secret ${name} set for production`);
}

console.log("Stripe (test mode): products and prices");
for (const plan of PLANS) {
  const found = await stripe<{ data: { id: string }[] }>("GET", `/prices?active=true&lookup_keys[]=${plan.lookupKey}`);
  if (found.data[0]) {
    console.log(`  ${plan.name}: price exists (${plan.lookupKey})`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", { name: plan.name, description: `${plan.units} Stockroom units a month` });
  await stripe("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
  });
  console.log(`  ${plan.name}: created ($${plan.cents / 100} a month, ${plan.lookupKey})`);
}

console.log(`Webhook endpoint: ${WEBHOOK_URL}`);
const endpoints = await stripe<{ data: { id: string; url: string }[] }>("GET", "/webhook_endpoints?limit=100");
const existing = endpoints.data.find((e) => e.url === WEBHOOK_URL);
if (existing) {
  console.log(`  exists (${existing.id}); its signing secret was set when it was created. Delete it in Stripe to make a new one.`);
} else {
  const form: Record<string, string> = { url: WEBHOOK_URL, description: "Stockroom Inventory (step 21)" };
  EVENTS.forEach((e, i) => (form[`enabled_events[${i}]`] = e));
  const created = await stripe<{ id: string; secret: string }>("POST", "/webhook_endpoints", form);
  console.log(`  created (${created.id})`);
  putSecret("STRIPE_WEBHOOK_SECRET", created.secret);
}
putSecret("STRIPE_SECRET_KEY", key);
console.log("Done.");
