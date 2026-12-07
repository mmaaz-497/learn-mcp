import { DurableObject, env } from "cloudflare:workers";
import { type Tenant, tenantObjectName } from "./tenant";
import { toolError } from "./tool-result";

/*
 * PER-USER STATE WITH A DURABLE OBJECT (step 11).
 *
 * The Worker that serves /mcp keeps nothing between requests: the next call
 * may reach a different copy of it (book lesson 17.4). Some state still has to
 * outlive one call and be EXACT:
 *
 * - a draft order a rep builds over several messages;
 * - a count of their recent write calls, for a rate limit two parallel calls
 *   must not both slip past.
 *
 * Workers KV can be a minute out of date, and Neon is the place for business
 * records, not half-built drafts and counters. A Durable Object fits: there is
 * ONE object per name, every request for that name reaches that one object,
 * and its storage sits right beside it. Calls to one object are handled one at
 * a time around each storage operation, so a read-then-write inside a method
 * cannot be interleaved with another call's.
 *
 * The /mcp handler stays stateless (createMcpHandler, a fresh McpServer per
 * request). This object holds APPLICATION state behind the verified user, not
 * an MCP session: the old McpAgent pattern made one object per connection,
 * which the 2026-07-28 spec no longer has.
 */

/** A rep may make this many write calls... */
export const WRITE_LIMIT = 20;
/** ...in any window of this length (a sliding window, so there is no reset moment to game). */
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is thrown away by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** The same limits create_order puts on an order, so a draft that fits here also fits there. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  customer: string | null;
  lines: DraftLine[];
  /** Goes up by one on every change, so submit_draft can tell whether the draft moved under it. */
  version: number;
  updatedAt: string;
}

export interface DraftChange {
  customer?: string;
  lines?: DraftLine[];
  removeProducts?: string[];
}

export type DraftResult = { ok: true; draft: Draft } | { ok: false; error: string };
/** Step 15: at most this many webhook subscriptions per user. */
export const MAX_SUBSCRIPTIONS = 10;

/** One webhook subscription (the MCP Events extension, webhook mode). */
export interface EventSubscription {
  /** Derived from (company, user, url, name, arguments), so subscribing again refreshes it. */
  id: string;
  name: string;
  url: string;
  /** The client's own signing secret (whsec_...). Never returned to anyone. */
  secret: string;
  createdAt: string;
  /** After this the subscription is gone unless the client subscribes again. */
  refreshBefore: string;
  status: { active: boolean; lastDeliveryAt: string | null; lastError: string | null; failedSince: string | null };
}

export type WriteSlot = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export class UserState extends DurableObject<Env> {
  // ---------------------------------------------------------------------
  // The draft order
  // ---------------------------------------------------------------------

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  /**
   * Adds lines (quantities of a product already in the draft are added
   * together), removes products, or sets the customer. Every check happens
   * before anything is saved, so a refused change leaves the draft as it was.
   */
  async changeDraft(change: DraftChange): Promise<DraftResult> {
    const current = await this.getDraft();
    const lines = new Map((current?.lines ?? []).map((line) => [line.product, line.quantity]));

    for (const product of change.removeProducts ?? []) lines.delete(product);
    for (const line of change.lines ?? []) {
      const quantity = (lines.get(line.product) ?? 0) + line.quantity;
      if (quantity > MAX_LINE_QUANTITY) {
        return { ok: false, error: `${line.product} would reach ${quantity} units; one line can hold at most ${MAX_LINE_QUANTITY}.` };
      }
      lines.set(line.product, quantity);
    }
    if (lines.size > MAX_DRAFT_LINES) {
      return { ok: false, error: `A draft can hold at most ${MAX_DRAFT_LINES} different products.` };
    }

    const now = Date.now();
    const draft: Draft = {
      customer: change.customer ?? current?.customer ?? null,
      lines: [...lines].map(([product, quantity]) => ({ product, quantity })),
      version: (current?.version ?? 0) + 1,
      updatedAt: new Date(now).toISOString(),
    };
    await this.ctx.storage.put("draft", draft);
    // Each change pushes the clean-up back to 24 hours from now. An object
    // has one alarm; setting it again replaces the old time.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Returns true when there was a draft to clear. */
  async clearDraft(): Promise<boolean> {
    const had = (await this.getDraft()) !== null;
    await this.ctx.storage.delete("draft");
    return had;
  }

  /**
   * Clears the draft only if it is still the version submit_draft saved as an
   * order. If another call changed it in the meantime (two messages at once),
   * the newer lines are kept rather than silently thrown away.
   */
  async clearDraftIf(version: number): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || draft.version !== version) return false;
    await this.ctx.storage.delete("draft");
    return true;
  }

  // ---------------------------------------------------------------------
  // The rate limit
  // ---------------------------------------------------------------------

  /**
   * Takes one write slot, or says how long to wait. The object keeps the
   * times of the write calls in the last minute. Because every call for this
   * user reaches this one object, and the read and the write below are not
   * interleaved with another call's, two parallel calls can never both see
   * "19" and both go through.
   */
  async takeWriteSlot(): Promise<WriteSlot> {
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);

    if (recent.length >= WRITE_LIMIT) {
      await this.ctx.storage.put("writes", recent);
      // The oldest call in the window is the next one to drop out of it.
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]! + WRITE_WINDOW_MS - now) / 1000));
      return { ok: false, retryAfterSeconds };
    }

    recent.push(now);
    await this.ctx.storage.put("writes", recent);
    // Make sure the object cleans up after itself even if it never holds a
    // draft. Only set when none is pending, so a draft's later alarm stays.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  // ---------------------------------------------------------------------
  // Step 15: event subscriptions (webhook delivery)
  // ---------------------------------------------------------------------

  /**
   * This user's webhook subscriptions, by subscription id. They live here, in
   * the user's own object, because a subscription belongs to one person in one
   * company: the object's name (org:<orgId>:user:<userId>) already says whose
   * it is, so no subscription can ever be listed or changed by anyone else.
   */
  private async subscriptions(): Promise<Record<string, EventSubscription>> {
    return (await this.ctx.storage.get<Record<string, EventSubscription>>("event-subs")) ?? {};
  }

  /** Adds or refreshes one subscription (same id = same principal, url, name and arguments). */
  async putSubscription(sub: EventSubscription): Promise<{ ok: true } | { ok: false; limit: number }> {
    const subs = await this.subscriptions();
    const live = Object.values(subs).filter((s) => Date.parse(s.refreshBefore) > Date.now() && s.id !== sub.id);
    if (live.length >= MAX_SUBSCRIPTIONS) return { ok: false, limit: MAX_SUBSCRIPTIONS };
    // A refresh keeps the delivery history of the subscription it replaces.
    subs[sub.id] = { ...sub, status: subs[sub.id]?.status ?? sub.status };
    await this.ctx.storage.put("event-subs", subs);
    // Make sure the clean-up runs by the time this subscription expires.
    const expires = Date.parse(sub.refreshBefore);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > expires) await this.ctx.storage.setAlarm(expires);
    return { ok: true };
  }

  /** Returns true when a subscription was removed. */
  async removeSubscription(id: string): Promise<boolean> {
    const subs = await this.subscriptions();
    if (!subs[id]) return false;
    delete subs[id];
    await this.ctx.storage.put("event-subs", subs);
    return true;
  }

  /** A live (not expired) subscription, or null. */
  async getSubscription(id: string): Promise<EventSubscription | null> {
    const sub = (await this.subscriptions())[id];
    return sub && Date.parse(sub.refreshBefore) > Date.now() ? sub : null;
  }

  /** The ids of this user's live subscriptions to one event type. */
  async subscriptionIdsFor(name: string): Promise<string[]> {
    const now = Date.now();
    return Object.values(await this.subscriptions())
      .filter((s) => s.name === name && s.status.active && Date.parse(s.refreshBefore) > now)
      .map((s) => s.id);
  }

  /** Records how the last delivery went, for deliveryStatus. */
  async recordDelivery(id: string, error: string | null): Promise<void> {
    const subs = await this.subscriptions();
    const sub = subs[id];
    if (!sub) return;
    const now = new Date().toISOString();
    sub.status = error
      ? { ...sub.status, lastError: error, failedSince: sub.status.failedSince ?? now }
      : { active: true, lastDeliveryAt: now, lastError: null, failedSince: null };
    await this.ctx.storage.put("event-subs", subs);
  }

  /** Removes every subscription: the user has left the company. */
  async clearSubscriptions(): Promise<void> {
    await this.ctx.storage.delete("event-subs");
  }

  /** Endpoints that have passed the challenge for this user, so a refresh does not repeat it. */
  async isVerified(url: string): Promise<boolean> {
    return ((await this.ctx.storage.get<string[]>("verified-urls")) ?? []).includes(url);
  }

  async markVerified(url: string): Promise<void> {
    const urls = (await this.ctx.storage.get<string[]>("verified-urls")) ?? [];
    if (!urls.includes(url)) await this.ctx.storage.put("verified-urls", [...urls, url].slice(-MAX_SUBSCRIPTIONS));
  }

  /**
   * The last threshold sent to this user. Returns true the FIRST time a given
   * month and target is claimed, false every time after, so the same
   * "you reached your target" never reaches this user twice, even if the event
   * itself were somehow queued twice. (The event id already makes a copy
   * harmless; this is the second guard, per user.)
   */
  async claimThreshold(month: string, threshold: number): Promise<boolean> {
    const key = `${month}:${threshold}`;
    const sent = (await this.ctx.storage.get<string[]>("thresholds-sent")) ?? [];
    if (sent.includes(key)) return false;
    // Keep the last 24 only: a year of months with a target change or two.
    await this.ctx.storage.put("thresholds-sent", [...sent, key].slice(-24));
    return true;
  }

  // ---------------------------------------------------------------------
  // Clean-up
  // ---------------------------------------------------------------------

  /**
   * Runs when the alarm time arrives, even if no request comes. An idle draft
   * (untouched for 24 hours) goes, expired subscriptions go, and the write log
   * keeps only the last minute. Step 15: this used to delete EVERYTHING once
   * the draft was gone; now the object also holds subscriptions, so it removes
   * only what has expired and wakes again for whatever expires next.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const wakeAt: number[] = [];

    const draft = await this.getDraft();
    if (draft) {
      const expires = Date.parse(draft.updatedAt) + DRAFT_TTL_MS;
      if (expires > now) wakeAt.push(expires);
      else await this.ctx.storage.delete("draft");
    }

    const writes = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (writes.length > 0) {
      await this.ctx.storage.put("writes", writes);
      wakeAt.push(now + WRITE_WINDOW_MS);
    } else {
      await this.ctx.storage.delete("writes");
    }

    const subs = await this.subscriptions();
    const live = Object.fromEntries(Object.entries(subs).filter(([, s]) => Date.parse(s.refreshBefore) > now));
    if (Object.keys(live).length > 0) {
      await this.ctx.storage.put("event-subs", live);
      wakeAt.push(Math.min(...Object.values(live).map((s) => Date.parse(s.refreshBefore))));
    } else {
      // No subscriptions left: the verified endpoints and threshold memory go too.
      await this.ctx.storage.delete(["event-subs", "verified-urls"]);
    }

    if (wakeAt.length > 0) await this.ctx.storage.setAlarm(Math.min(...wakeAt));
    else await this.ctx.storage.deleteAll();
  }
}

/**
 * The signed-in user's own object. The name comes ONLY from the verified
 * tenant (org:<orgId>:user:<userId>), never from tool input: whoever could
 * choose the name could read or fill another person's draft, or spend their
 * rate limit. The company is part of the name, so the same user in two
 * companies has two separate objects.
 */
export function userStateFor(tenant: Pick<Tenant, "orgId" | "userId">) {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}

/**
 * Called first thing in every write tool. Returns null when the call may go
 * ahead, or a recoverable tool error that tells the model when to try again.
 */
export async function checkWriteLimit(tenant: Pick<Tenant, "orgId" | "userId">) {
  const slot = await userStateFor(tenant).takeWriteSlot();
  if (slot.ok) return null;
  return toolError(
    `Rate limit reached: at most ${WRITE_LIMIT} changes per user per minute. ` +
      `Nothing was changed. Try again in ${slot.retryAfterSeconds} seconds, and tell the user why you are waiting.`,
  );
}
