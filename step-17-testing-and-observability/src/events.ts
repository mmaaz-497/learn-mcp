import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { inSpan } from "./observe";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { currentRole, inCompany } from "./background";
import { type Sql, type Tx, forTenant } from "./db";
import { type Tenant, type TenantEnvelope, envelopeFor, tenantObjectName } from "./tenant";
import { asText, toolError } from "./tool-result";
import { type EventSubscription, MAX_SUBSCRIPTIONS } from "./user-state";

/*
 * STEP 15: BUSINESS EVENTS (the io.modelcontextprotocol/events extension).
 *
 * Until now the model learned something only when it asked. Events let the
 * server say "this happened" on its own. Two events:
 *
 *   order.created            an order was saved (create_order, submit_draft)
 *   sales.threshold_reached  a month's sales reached the company's monthly target
 *
 * THE PATH OF ONE EVENT
 *
 *   create_order ─► order saved in Neon ─► message on the EVENTS queue ─► tool answers
 *                                                   │  (a slow client never blocks the tool)
 *                                                   ▼
 *                                  consumer: INSERT into sales.events
 *                                  (a copy of the same event inserts nothing)
 *                                                   │
 *                        ┌──────────────────────────┴───────────────────────┐
 *                        ▼                                                  ▼
 *            events/poll, list_recent_events               one "deliver" message per webhook
 *            read the log, under row-level security         subscriber IN THE SAME COMPANY
 *
 * THREE DELIVERY MODES, TWO OFFERED. The extension defines poll, push
 * (events/stream, one long-lived SSE response per subscription) and webhook.
 * This Worker is stateless and answers every request on its own, so it offers:
 *   - poll:    events/poll reads the log. Needs no server state at all.
 *   - webhook: events/subscribe stores the subscription in the user's
 *              UserState Durable Object; the consumer POSTs each event to it,
 *              signed (Standard Webhooks). ChatGPT supports webhook only.
 * Push is not offered (events/list says so per event type): holding an open
 * stream per subscriber is exactly the per-connection state this server does
 * not keep. Claude supports none of the three yet (client matrix, Nov 2026),
 * which is why list_recent_events exists.
 *
 * TENANT ISOLATION. Every event carries the tenant envelope. It is stored with
 * its company's org_id under row-level security, read back only inside the
 * caller's company transaction, and delivered only to members of that company,
 * each re-checked in D1 right before the POST. Poll cursors are stamped with
 * the company and refused anywhere else.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_QUEUE = "events-step-17";
export const EVENT_DLQ = "events-step-17-dlq";

/** The extension's error codes (provisional in the spec, SEP-3415). */
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;

/** How long a poller should wait when nothing new came back. */
const NEXT_POLL_MS = 10_000;
/** Webhook subscriptions last a day unless refreshed, and never more than a week. */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// The two events and their payloads
// ---------------------------------------------------------------------------

/**
 * order.created: an order was saved.
 *
 * Small and actionable: enough for a model to say "Karachi Foods just ordered
 * 12,400" and, if it wants more, to call list_orders with the reference. It
 * carries the customer's business NAME only: never an email, phone or address,
 * because an event can be delivered to places a tool result never goes.
 */
const orderCreated = z.object({
  orderRef: z.string().describe("The order's reference, e.g. ORD-20261130-0042. Use list_orders to see the order."),
  orderDate: z.string().describe("The order's date, YYYY-MM-DD."),
  customerName: z.string().describe("The customer's business name."),
  total: z.number().describe("The order total, in `currency`."),
  currency: z.string().describe("ISO 4217 currency code, from the company's settings."),
});

/**
 * sales.threshold_reached: a month's total sales reached the company's monthly
 * target (update_company_settings, monthlySalesTarget).
 *
 * Sent ONCE per month and target. Its eventId is built from the month and the
 * target, not drawn at random, so however many orders arrive after the target
 * is reached, they all name the same event and the log keeps one.
 */
const thresholdReached = z.object({
  month: z.string().describe("The month, YYYY-MM."),
  total: z.number().describe("The month's total sales when the event was raised, in `currency`."),
  threshold: z.number().describe("The company's monthly sales target that was reached."),
  currency: z.string().describe("ISO 4217 currency code."),
});

export const EVENT_TYPES = {
  "order.created": {
    description: "A new sales order was saved for your company. Carries the order reference, customer name and total.",
    payload: orderCreated,
  },
  "sales.threshold_reached": {
    description:
      "Your company's sales for a month reached its monthly sales target. Sent once per month and target. " +
      "A good moment to offer the month's sales report (generate_sales_report).",
    payload: thresholdReached,
  },
} as const;

export type EventName = keyof typeof EVENT_TYPES;
const EVENT_NAMES = Object.keys(EVENT_TYPES) as [EventName, ...EventName[]];
const eventName = z.enum(EVENT_NAMES);

/** What one event looks like inside the server and on the queue. */
const businessEvent = z.object({
  eventId: z.string().min(1).max(200),
  name: eventName,
  /** ISO 8601, when it happened. */
  timestamp: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type BusinessEvent = z.infer<typeof businessEvent>;

const envelope = z.object({ orgId: z.string(), userId: z.string(), requestId: z.string() });

/** "Store this event and fan it out." Sent by the tool that caused it. */
const eventMessage = z.object({ kind: z.literal("event"), tenant: envelope, event: businessEvent });
/** "POST this event to this one subscription." Sent by the consumer, one per subscriber. */
const deliverMessage = z.object({
  kind: z.literal("deliver"),
  /** The SUBSCRIBER's envelope: their membership is checked again before the POST. */
  tenant: envelope,
  subscriptionId: z.string(),
  /** Made once, kept across retries, so the receiver can drop a repeat (Standard Webhooks). */
  webhookId: z.string(),
  event: businessEvent.extend({ cursor: z.string().nullable() }),
});
const queueMessage = z.discriminatedUnion("kind", [eventMessage, deliverMessage]);
export type EventMessage = z.infer<typeof eventMessage>;
type DeliverMessage = z.infer<typeof deliverMessage>;

// ---------------------------------------------------------------------------
// Emitting: called by the tools, after their own transaction has committed
// ---------------------------------------------------------------------------

export interface SavedOrder {
  orderRef: string;
  orderDate: string;
  customer: string;
  total: number;
}

/**
 * Puts order.created, and sales.threshold_reached when the month has reached
 * its target, on the queue. Called after the order's transaction COMMITTED, so
 * an event never describes an order that was rolled back.
 *
 * It never fails the tool: the order is already saved, and the user must hear
 * that. A failure here is logged; the order is still visible in list_orders.
 */
export async function emitOrderEvents(
  tenant: Tenant,
  order: SavedOrder,
  monthTotal: number,
  settings: { currency: string; monthlySalesTarget: number },
): Promise<void> {
  const tenantEnvelope = envelopeFor(tenant);
  const now = new Date().toISOString();
  const messages: EventMessage[] = [
    {
      kind: "event",
      tenant: tenantEnvelope,
      event: {
        eventId: `evt_${crypto.randomUUID()}`,
        name: "order.created",
        timestamp: now,
        data: orderCreated.parse({
          orderRef: order.orderRef,
          orderDate: order.orderDate,
          customerName: order.customer,
          total: order.total,
          currency: settings.currency,
        }),
      },
    },
  ];

  // "At or above", not "just crossed": two orders saved at the same moment
  // could each miss the other's total and both think the month was still
  // short. Checking "at or above" on every order cannot miss, and the fixed
  // eventId turns every repeat into the same row.
  const month = order.orderDate.slice(0, 7);
  const target = settings.monthlySalesTarget;
  if (target > 0 && monthTotal >= target) {
    messages.push({
      kind: "event",
      tenant: tenantEnvelope,
      event: {
        eventId: `evt_threshold_${month}_${target}`,
        name: "sales.threshold_reached",
        timestamp: now,
        data: thresholdReached.parse({ month, total: monthTotal, threshold: target, currency: settings.currency }),
      },
    });
  }

  try {
    await inSpan("queue.send", { queue: EVENT_QUEUE, messages: messages.length, orgId: tenantEnvelope.orgId }, () =>
      env.EVENTS.sendBatch(messages.map((body) => ({ body }))),
    );
  } catch (error) {
    console.error(JSON.stringify({ ...tenantEnvelope, event: "events.emit_failed", orderRef: order.orderRef, error: String(error) }));
  }
}

/** The month's total sales so far, inside the caller's company transaction. */
export async function monthTotal(tx: Tx, orgId: string, orderDate: string): Promise<number> {
  const [row] = await tx`
    SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS total
    FROM sales.orders o
    JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = ${orgId}
      AND o.order_date >= date_trunc('month', ${orderDate}::date)
      AND o.order_date <  date_trunc('month', ${orderDate}::date) + interval '1 month'`;
  return (row?.total as number) ?? 0;
}

// ---------------------------------------------------------------------------
// The consumer
// ---------------------------------------------------------------------------

/** The queue() entry point for the events queue and its dead-letter queue. */
export async function handleEventQueue(batch: MessageBatch<unknown>): Promise<void> {
  const fromDlq = batch.queue === EVENT_DLQ;
  for (const message of batch.messages) {
    const parsed = queueMessage.safeParse(message.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "events.bad_message", queue: batch.queue, id: message.id }));
      message.ack();
      continue;
    }
    const msg = parsed.data;
    const log = (outcome: string, extra: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ ...msg.tenant, eventId: msg.event.eventId, name: msg.event.name, event: `events.${outcome}`, attempts: message.attempts, ...extra }));
    try {
      if (fromDlq) {
        // Every retry failed. For a delivery, the subscription records why,
        // so the next events/subscribe shows it in deliveryStatus.
        if (msg.kind === "deliver") await subscriberState(msg.tenant).recordDelivery(msg.subscriptionId, "gave_up_after_retries");
        log("dlq");
        message.ack();
        continue;
      }
      if (msg.kind === "event") {
        const stored = await processEventMessage(msg);
        if (stored.outcome === "stored") await fanOut(msg, stored.cursor);
        log(stored.outcome);
      } else {
        log(await deliverWebhook(msg));
      }
      message.ack();
    } catch (error) {
      log("error", { error: String(error) });
      // Back off: 10 s, 20 s, 40 s, 80 s, then the dead-letter queue.
      message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
    }
  }
}

/**
 * Writes one event to its company's log. Exported for the tests.
 *
 * "duplicate" means this exact event is already in the log: the queue
 * delivered the message twice, or a later order raised the same threshold
 * event. Either way nothing is written and nothing is sent again.
 */
export async function processEventMessage(msg: EventMessage): Promise<{ outcome: "stored" | "duplicate"; cursor: string | null }> {
  const { orgId, userId, requestId } = msg.tenant;
  const { event } = msg;
  const inserted = await inCompany(orgId, (tx) => tx`
    INSERT INTO sales.events (org_id, event_id, name, data, occurred_at, caused_by, request_id)
    VALUES (${orgId}, ${event.eventId}, ${event.name}, ${tx.json(event.data as never)}, ${event.timestamp}::timestamptz, ${userId}, ${requestId})
    ON CONFLICT (org_id, event_id) DO NOTHING
    RETURNING seq::text AS seq`);
  const seq = inserted[0]?.seq as string | undefined;
  return seq ? { outcome: "stored", cursor: encodeCursor(orgId, seq) } : { outcome: "duplicate", cursor: null };
}

/** The UserState object of one member, named from the company and user only. */
function subscriberState(member: Pick<TenantEnvelope, "orgId" | "userId">) {
  return env.USER_STATE.getByName(tenantObjectName(member));
}

/**
 * Finds the webhook subscriptions for this event among the members of ITS
 * company only, and queues one delivery per subscription. The member list
 * comes from D1 for the event's own orgId, so a subscriber in another company
 * is never even looked at. Exported for the tests.
 */
export async function fanOut(
  msg: EventMessage,
  cursor: string | null,
  // false only in the tests, which check WHO would get a delivery without
  // POSTing to a made-up URL.
  send = true,
): Promise<DeliverMessage[]> {
  const { orgId, requestId } = msg.tenant;
  const { results } = await env.DB.prepare("SELECT userId FROM member WHERE organizationId = ?")
    .bind(orgId)
    .all<{ userId: string }>();

  const deliveries: DeliverMessage[] = [];
  for (const { userId } of results) {
    const state = subscriberState({ orgId, userId });
    const ids = await state.subscriptionIdsFor(msg.event.name);
    if (ids.length === 0) continue;
    if (msg.event.name === "sales.threshold_reached") {
      const data = thresholdReached.parse(msg.event.data);
      if (!(await state.claimThreshold(data.month, data.threshold))) continue;
    }
    for (const subscriptionId of ids) {
      deliveries.push({
        kind: "deliver",
        tenant: { orgId, userId, requestId },
        subscriptionId,
        webhookId: `msg_${crypto.randomUUID().replaceAll("-", "")}`,
        event: { ...msg.event, cursor },
      });
    }
  }
  // sendBatch takes at most 100 messages at a time.
  for (let i = 0; send && i < deliveries.length; i += 100) {
    const chunk = deliveries.slice(i, i + 100);
    await inSpan("queue.send", { queue: EVENT_QUEUE, messages: chunk.length }, () => env.EVENTS.sendBatch(chunk.map((body) => ({ body }))));
  }
  return deliveries;
}

/** A non-2xx the receiver may recover from: retry. Thrown so the queue retries the message. */
class RetryableDelivery extends Error {}

/**
 * POSTs one event to one subscription.
 *
 * AUTHORITY AT RUN TIME. The delivery may run minutes after the event, and the
 * subscriber may have been removed from the company since. So their membership
 * is read from D1 now; a removed subscriber gets nothing, and their
 * subscriptions are deleted.
 */
async function deliverWebhook(msg: DeliverMessage): Promise<string> {
  const state = subscriberState(msg.tenant);
  if ((await currentRole(msg.tenant.orgId, msg.tenant.userId)) === null) {
    await state.clearSubscriptions();
    return "refused_not_a_member";
  }
  const sub = await state.getSubscription(msg.subscriptionId);
  if (!sub) return "subscription_gone";

  const { eventId, name, timestamp, data, cursor } = msg.event;
  const body = JSON.stringify({ eventId, name, timestamp, data, cursor });
  let status: number;
  try {
    status = await signedPost(sub, msg.webhookId, body);
  } catch (error) {
    await state.recordDelivery(sub.id, error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_refused");
    throw new RetryableDelivery(`delivery failed: ${String(error)}`);
  }
  if (status >= 200 && status < 300) {
    await state.recordDelivery(sub.id, null);
    return "delivered";
  }
  if (status === 410) {
    // The receiver says this subscription is gone for good.
    await state.removeSubscription(sub.id);
    return "receiver_gone";
  }
  await state.recordDelivery(sub.id, status >= 500 ? "http_5xx" : "http_4xx");
  // 413 (too large) and other 4xx will fail the same way again.
  if (status === 413 || (status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429)) return `rejected_${status}`;
  throw new RetryableDelivery(`receiver answered ${status}`);
}

// ---------------------------------------------------------------------------
// Webhook signing (Standard Webhooks, as the extension specifies)
// ---------------------------------------------------------------------------

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

function secretBytes(secret: string): Uint8Array | null {
  const match = SECRET.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * webhook-signature: "v1," + base64(HMAC-SHA256(secret, id + "." + timestamp + "." + body)).
 * The receiver computes the same thing with the secret it gave us, so it can
 * tell the POST really came from this server and was not changed on the way.
 */
async function signature(secret: string, webhookId: string, timestamp: string, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("stored secret is malformed");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

async function signedPost(sub: Pick<EventSubscription, "id" | "url" | "secret">, webhookId: string, body: string): Promise<number> {
  // A fresh timestamp (and so signature) on every try: receivers refuse old ones.
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(sub.url, {
    method: "POST",
    // A redirect could send the event somewhere the subscriber never chose.
    redirect: "manual",
    signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": timestamp,
      "webhook-signature": await signature(sub.secret, webhookId, timestamp, body),
      "X-MCP-Subscription-Id": sub.id,
    },
    body,
  });
  // Only the status matters; read the body away so the connection is freed.
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
}

/**
 * The challenge handshake, before a subscription goes live: we POST a random
 * challenge, signed, and the endpoint must echo it. It proves the URL belongs
 * to the client that subscribed, so nobody can point our events at a stranger.
 */
async function verifyEndpoint(sub: Pick<EventSubscription, "id" | "url" | "secret">): Promise<boolean> {
  const challenge = crypto.randomUUID();
  const webhookId = `msg_verification_${crypto.randomUUID().replaceAll("-", "")}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "verification", challenge });
  try {
    const response = await fetch(sub.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": timestamp,
        "webhook-signature": await signature(sub.secret, webhookId, timestamp, body),
        "X-MCP-Subscription-Id": sub.id,
      },
      body,
    });
    if (response.status < 200 || response.status >= 300) return false;
    const echoed = ((await response.json().catch(() => null)) as { challenge?: unknown } | null)?.challenge;
    if (typeof echoed !== "string") return false;
    const a = new TextEncoder().encode(echoed);
    const b = new TextEncoder().encode(challenge);
    return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** https only, and not an address inside a private network. */
function webhookUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "delivery.url is not a URL.";
  }
  if (url.protocol !== "https:") return "delivery.url must use https.";
  if (url.username || url.password) return "delivery.url must not carry a user name or password.";
  const host = url.hostname.toLowerCase();
  const ipLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
  if (ipLiteral || host === "localhost" || /\.(localhost|local|internal|lan|home)$/.test(host)) {
    return "delivery.url must be a public host name, not an IP address or a local name.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Poll cursors
// ---------------------------------------------------------------------------

/**
 * An opaque cursor: "v1|<orgId>|<seq>", base64url. The company is inside it,
 * like step 07's list_orders cursors, so a cursor pasted into another
 * company's connection is refused instead of read.
 */
export function encodeCursor(orgId: string, seq: string): string {
  return btoa(`v1|${orgId}|${seq}`).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(orgId: string, raw: string): string | null {
  try {
    const [version, org, seq, ...extra] = atob(raw.replaceAll("-", "+").replaceAll("_", "/")).split("|");
    if (version !== "v1" || org !== orgId || extra.length > 0 || !/^\d{1,19}$/.test(seq ?? "")) return null;
    return seq!;
  } catch {
    return null;
  }
}

interface EventRow {
  event_id: string;
  name: EventName;
  data: Record<string, unknown>;
  occurred_at: string;
  seq: string;
}

/** The company's newest seq, or "0" before its first event. */
async function headSeq(tx: Tx, orgId: string): Promise<string> {
  const [row] = await tx`SELECT coalesce(max(seq), 0)::text AS seq FROM sales.events WHERE org_id = ${orgId}`;
  return (row?.seq as string) ?? "0";
}

const occurrence = (row: EventRow) => ({
  eventId: row.event_id,
  name: row.name,
  timestamp: new Date(row.occurred_at).toISOString(),
  data: row.data,
});

// ---------------------------------------------------------------------------
// The protocol methods and the fallback tool
// ---------------------------------------------------------------------------

const noArguments = z.object({}).strict();

function knownEvent(name: string): EventName {
  const parsed = eventName.safeParse(name);
  if (!parsed.success) throw new ProtocolError(NOT_FOUND, `No event type called "${name}". Call events/list to see them.`, { kind: "event" });
  return parsed.data;
}

function checkArguments(args: unknown): void {
  if (!noArguments.safeParse(args ?? {}).success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "These event types take no arguments; send {}.");
  }
}

/** Stable id for (company, user, url, name, arguments), so a repeat subscribe refreshes the same one. */
async function subscriptionId(tenant: Tenant, url: string, name: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([tenant.orgId, tenant.userId, url, name, {}])));
  return `sub_${[...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function registerEventMethods(server: McpServer, tenant: Tenant, sql: Sql): void {
  const orgId = tenant.orgId;
  const userState = subscriberState(tenant);

  // Advertise the extension. No listChanged: the two event types are fixed.
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  // ---- events/list: which events exist, how they are delivered, what they carry ----
  server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).passthrough() }, async () => ({
    resultType: "complete",
    events: EVENT_NAMES.map((name) => ({
      name,
      description: EVENT_TYPES[name].description,
      delivery: ["poll", "webhook"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
    })),
  }));

  // ---- events/poll: "anything new since my cursor?" ----
  server.server.setRequestHandler(
    "events/poll",
    {
      params: z.object({
        name: z.string().max(100),
        arguments: z.unknown().optional(),
        cursor: z.string().max(200).nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        maxEvents: z.number().int().min(1).optional(),
      }).passthrough(),
    },
    async (params) => {
      const name = knownEvent(params.name);
      checkArguments(params.arguments);
      const max = Math.min(params.maxEvents ?? 20, 50);
      let after: string | null = null;
      if (params.cursor) {
        after = decodeCursor(orgId, params.cursor);
        if (after === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "That cursor is not valid for this connection. Poll again with cursor null.");
      }
      const since = params.maxAgeMs !== undefined ? new Date(Date.now() - params.maxAgeMs).toISOString() : null;

      return forTenant(sql, orgId, async (tx) => {
        // cursor null, no maxAgeMs: "start from now", so no history comes back.
        if (after === null && since === null) {
          return { resultType: "complete", events: [], cursor: encodeCursor(orgId, await headSeq(tx, orgId)), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
        }
        const rows = (await tx`
          SELECT event_id, name, data, occurred_at::text AS occurred_at, seq::text AS seq
          FROM sales.events
          WHERE org_id = ${orgId} AND name = ${name}
            AND seq > ${after ?? "0"}::bigint
            AND (${since}::timestamptz IS NULL OR occurred_at >= ${since}::timestamptz)
          ORDER BY seq
          LIMIT ${max + 1}`) as unknown as EventRow[];
        const hasMore = rows.length > max;
        const page = hasMore ? rows.slice(0, max) : rows;
        // The cursor moves past what was returned; with nothing new, it moves
        // to the company's newest event so the next poll starts from there.
        const cursorSeq = page.at(-1)?.seq ?? (await headSeq(tx, orgId));
        return {
          resultType: "complete",
          events: page.map(occurrence),
          cursor: encodeCursor(orgId, cursorSeq),
          // The log keeps every event, so a poll never skips any.
          truncated: false,
          hasMore,
          nextPollMs: hasMore ? 0 : NEXT_POLL_MS,
        };
      });
    },
  );

  // ---- events/subscribe: webhook mode ----
  server.server.setRequestHandler(
    "events/subscribe",
    {
      params: z.object({
        name: z.string().max(100),
        arguments: z.unknown().optional(),
        delivery: z.object({ mode: z.string(), url: z.string().max(2000), secret: z.string().max(200) }),
        cursor: z.string().max(200).nullable().optional(),
        maxAgeMs: z.number().int().min(0).optional(),
        ttlMs: z.number().int().min(0).nullable().optional(),
      }).passthrough(),
    },
    async (params) => {
      const name = knownEvent(params.name);
      checkArguments(params.arguments);
      if (params.delivery.mode !== "webhook") {
        throw new ProtocolError(UNSUPPORTED, "Unsupported", { reason: "events/subscribe is for webhook delivery; use events/poll to poll." });
      }
      const urlProblem = webhookUrlProblem(params.delivery.url);
      if (urlProblem) throw new ProtocolError(ProtocolErrorCode.InvalidParams, urlProblem);
      if (!secretBytes(params.delivery.secret)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
      }

      const url = params.delivery.url;
      const id = await subscriptionId(tenant, url, name);
      const sub: EventSubscription = {
        id,
        name,
        url,
        secret: params.delivery.secret,
        createdAt: new Date().toISOString(),
        // The client suggests, the server decides: never more than a week.
        refreshBefore: new Date(Date.now() + Math.max(MIN_TTL_MS, Math.min(params.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS))).toISOString(),
        status: { active: true, lastDeliveryAt: null, lastError: null, failedSince: null },
      };

      if (!(await userState.isVerified(url))) {
        if (!(await verifyEndpoint(sub))) {
          throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The webhook endpoint did not echo the verification challenge.", { reason: "challenge_failed" });
        }
        await userState.markVerified(url);
      }
      const saved = await userState.putSubscription(sub);
      if (!saved.ok) {
        throw new ProtocolError(RESOURCE_EXHAUSTED, `At most ${MAX_SUBSCRIPTIONS} webhook subscriptions per user. Unsubscribe from one first.`, { limit: "subscriptions", max: MAX_SUBSCRIPTIONS });
      }
      const current = await userState.getSubscription(id);
      const head = await forTenant(sql, orgId, (tx) => headSeq(tx, orgId));
      return {
        resultType: "complete",
        id,
        refreshBefore: sub.refreshBefore,
        // Webhook delivery starts from now: past events are read with events/poll.
        cursor: encodeCursor(orgId, head),
        truncated: false,
        deliveryStatus: current?.status ?? sub.status,
      };
    },
  );

  // ---- events/unsubscribe ----
  server.server.setRequestHandler(
    "events/unsubscribe",
    {
      params: z.object({ name: z.string().max(100), arguments: z.unknown().optional(), delivery: z.object({ url: z.string().max(2000) }) }).passthrough(),
    },
    async (params) => {
      const name = knownEvent(params.name);
      checkArguments(params.arguments);
      const removed = await userState.removeSubscription(await subscriptionId(tenant, params.delivery.url, name));
      if (!removed) throw new ProtocolError(NOT_FOUND, "No such subscription.", { kind: "subscription" });
      return { resultType: "complete" };
    },
  );

  // ---- events/stream: push mode is not offered (see the top of this file) ----
  server.server.setRequestHandler("events/stream", { params: z.object({}).passthrough() }, async () => {
    throw new ProtocolError(UNSUPPORTED, "Unsupported", { reason: "Push delivery is not offered by this server. Use events/poll or a webhook." });
  });

  // ---- list_recent_events: the same log, for clients without the extension ----
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description:
        "List what has happened recently in your company, newest first: new orders (order.created) and months that " +
        "reached the monthly sales target (sales.threshold_reached). Use this when the user asks \"what's new?\", " +
        "\"any new orders?\" or \"did we hit our target?\". When a sales.threshold_reached event appears, offer the " +
        "user that month's sales report with generate_sales_report. Each event has an eventId; the same eventId is " +
        "the same event, never a second one.",
      inputSchema: z.object({
        name: eventName.optional().describe("Only this kind of event. Leave out for both."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many events, 1 to 50. Defaults to 10."),
        cursor: z.string().max(200).optional().describe("The nextCursor from the previous page, for older events."),
      }),
      outputSchema: z.object({
        events: z.array(z.object({ eventId: z.string(), name: z.string(), timestamp: z.string(), data: z.record(z.string(), z.unknown()) })),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, limit, cursor }) => {
      const before = cursor ? decodeCursor(orgId, cursor) : null;
      if (cursor && before === null) return toolError("That cursor is not valid for this connection. Call list_recent_events again without a cursor.");
      const rows = (await forTenant(sql, orgId, (tx) => tx`
        SELECT event_id, name, data, occurred_at::text AS occurred_at, seq::text AS seq
        FROM sales.events
        WHERE org_id = ${orgId}
          AND (${name ?? null}::text IS NULL OR name = ${name ?? null}::text)
          AND (${before}::bigint IS NULL OR seq < ${before}::bigint)
        ORDER BY seq DESC
        LIMIT ${limit + 1}`)) as unknown as EventRow[];
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const events = page.map(occurrence);
      const nextCursor = hasMore && page.at(-1) ? encodeCursor(orgId, page.at(-1)!.seq) : null;
      if (events.length === 0) return toolError(cursor ? "No older events." : "No events yet in your company. Events start with the next order.");
      const more = nextCursor ? ` Older events: call again with cursor "${nextCursor}".` : "";
      return {
        content: [{ type: "text", text: `${events.length} event(s), newest first.${more}\n${asText(events)}` }],
        structuredContent: { events, nextCursor },
      };
    },
  );
}
