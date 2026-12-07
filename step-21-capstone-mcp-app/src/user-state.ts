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
 * - a purchase-order draft a staff member builds over several messages
 *   ("start an order for Lahore Packaging", "add 20 boxes of tape", "send it");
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

/** A user may make this many write calls... */
export const WRITE_LIMIT = 20;
/** ...in any window of this length (a sliding window, so there is no reset moment to game). */
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is thrown away by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** The same limits a purchase order has, so a draft that fits here also fits there. */
export const MAX_DRAFT_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;

export interface DraftLine {
  /** The product's SKU, as show_stock lists it. */
  sku: string;
  quantity: number;
}

export interface Draft {
  supplier: string | null;
  lines: DraftLine[];
  /** Goes up by one on every change, so submit_draft can tell whether the draft moved under it. */
  version: number;
  updatedAt: string;
}

export interface DraftChange {
  supplier?: string;
  lines?: DraftLine[];
  removeSkus?: string[];
}

export type DraftResult = { ok: true; draft: Draft } | { ok: false; error: string };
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
   * together), removes products, or sets the supplier. Every check happens
   * before anything is saved, so a refused change leaves the draft as it was.
   */
  async changeDraft(change: DraftChange): Promise<DraftResult> {
    const current = await this.getDraft();
    const lines = new Map((current?.lines ?? []).map((line) => [line.sku, line.quantity]));

    for (const sku of change.removeSkus ?? []) lines.delete(sku);
    for (const line of change.lines ?? []) {
      const quantity = (lines.get(line.sku) ?? 0) + line.quantity;
      if (quantity > MAX_LINE_QUANTITY) {
        return { ok: false, error: `${line.sku} would reach ${quantity} units; one line can hold at most ${MAX_LINE_QUANTITY}.` };
      }
      lines.set(line.sku, quantity);
    }
    if (lines.size > MAX_DRAFT_LINES) {
      return { ok: false, error: `A draft can hold at most ${MAX_DRAFT_LINES} different products.` };
    }

    const now = Date.now();
    const draft: Draft = {
      supplier: change.supplier ?? current?.supplier ?? null,
      lines: [...lines].map(([sku, quantity]) => ({ sku, quantity })),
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
  // Clean-up
  // ---------------------------------------------------------------------

  /**
   * Runs when the alarm time arrives, even if no request comes. An idle draft
   * (untouched for 24 hours) goes, and the write log keeps only the last minute.
   * When nothing is left, the object deletes all of its storage.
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

    if (wakeAt.length > 0) await this.ctx.storage.setAlarm(Math.min(...wakeAt));
    else await this.ctx.storage.deleteAll();
  }
}

/**
 * The signed-in user's own object. The name comes ONLY from the verified
 * tenant (org:<orgId>:user:<userId>), never from tool input: whoever could
 * choose the name could read or fill another person's purchase-order draft, or spend their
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
