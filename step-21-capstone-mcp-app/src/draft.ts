import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readSettings } from "./company";
import { type ConfirmContext, confirmFirst, confirmationOutput, confirmationTokenField } from "./confirm";
import { type Sql, forTenant } from "./db";
import { InventoryError, createPurchaseOrder } from "./inventory";
import type { Tenant } from "./tenant";
import { asText, toolError } from "./tool-result";
import { CONTROL_CHARS } from "./validation";
import { type Draft, MAX_DRAFT_LINES, MAX_LINE_QUANTITY, checkWriteLimit, userStateFor } from "./user-state";

/*
 * PURCHASE-ORDER DRAFTS (the Durable Objects extra).
 *
 * Staff rarely have a whole purchase order in one sentence: "start an order
 * for Lahore Packaging", then "add 20 boxes of tape", then "and 10 more of the
 * cartons", then "send it". The draft lives in the user's own UserState
 * Durable Object between those messages, and only submit_po_draft writes a
 * purchase order to Neon.
 *
 * Why not KV or Neon? KV can be up to a minute stale, so "add 10 more" could
 * be applied to an old draft. Neon is the record of real orders, not of
 * half-built ones. A Durable Object is one exact, strongly consistent object
 * per user, named org:<orgId>:user:<userId> from the VERIFIED token.
 */

export const skuField = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{2,30}$/, "A SKU such as PK-TAPE-48, as show_stock lists it.")
  .describe("The product's SKU, as show_stock lists it.");

export const noteField = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((text) => !CONTROL_CHARS.test(text), "The note may not contain control characters.");

export const poOutput = z.object({
  poRef: z.string(),
  supplier: z.string(),
  supplierEmail: z.string(),
  status: z.string(),
  note: z.string().nullable(),
  createdAt: z.string(),
  createdBy: z.string(),
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  receivedAt: z.string().nullable(),
  lines: z.array(z.object({ sku: z.string(), name: z.string(), quantity: z.number(), unitCost: z.number(), lineTotal: z.number() })),
  total: z.number(),
});

/**
 * Saves one purchase order in Neon. Shared by create_purchase_order (and the
 * reorder form, which calls it) and submit_po_draft, so both apply the same
 * checks and give the same errors.
 */
export async function placePurchaseOrder(
  sql: Sql,
  tenant: Tenant,
  supplier: string,
  lines: { sku: string; quantity: number }[],
  note?: string,
) {
  const { settings } = await readSettings(sql, tenant);
  try {
    const po = await forTenant(sql, tenant.orgId, (tx) =>
      createPurchaseOrder(tx, tenant, { supplier, lines, note, autoApproveLimit: settings.autoApproveLimit }),
    );
    const next =
      po.status === "approved"
        ? `It is within the auto-approve limit (${settings.currency} ${settings.autoApproveLimit}), so it is approved and can be sent to ${po.supplierEmail}.`
        : "It now waits for a manager to approve it (approve_purchase_order).";
    return {
      content: [
        {
          type: "text" as const,
          text: `Raised ${po.poRef} to ${po.supplier}: ${po.lines.length} line(s), total ${settings.currency} ${po.total}. ${next}`,
        },
      ],
      structuredContent: po,
    };
  } catch (error) {
    if (error instanceof InventoryError) return toolError(error.message);
    throw error;
  }
}

const draftOutput = z.object({
  supplier: z.string().nullable(),
  lines: z.array(z.object({ sku: z.string(), quantity: z.number() })),
  updatedAt: z.string().nullable(),
});

/** The draft as the model sees it: no internal version number. */
function show(draft: Draft | null) {
  return { supplier: draft?.supplier ?? null, lines: draft?.lines ?? [], updatedAt: draft?.updatedAt ?? null };
}

function draftReply(summary: string, draft: Draft | null) {
  const shown = show(draft);
  return { content: [{ type: "text" as const, text: `${summary}\n${asText(shown)}` }], structuredContent: shown };
}

export function registerDraftTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the purchase-order draft",
      description:
        "Start or build a purchase order over several messages. Use this when the user starts one (\"start an order for " +
        "Lahore Packaging\") or adds to it (\"add 20 of PK-TAPE-48\", \"10 more\"), even before everything is known. " +
        "Sets the supplier and adds SKU lines to the user's own draft, kept between messages for 24 hours after its last " +
        "change. Adding a SKU already in the draft adds the quantities together; use removeSkus to take one out. " +
        "When the user gives the whole order in one message use create_purchase_order; when they want suggestions for " +
        "low stock use open_reorder_form. Nothing is ordered until submit_po_draft.",
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).optional().describe("The supplier's name. Replaces any supplier already in the draft."),
        lines: z
          .array(z.object({ sku: skuField, quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).describe(`Units to add, 1 to ${MAX_LINE_QUANTITY}.`) }))
          .max(MAX_DRAFT_LINES)
          .optional()
          .describe("SKUs to add."),
        removeSkus: z.array(skuField).max(MAX_DRAFT_LINES).optional().describe("SKUs to take out of the draft."),
      }),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ supplier, lines, removeSkus }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!supplier && !lines?.length && !removeSkus?.length) {
        return toolError("Say what to change: a `supplier`, `lines` to add, or `removeSkus`.");
      }
      const result = await userStateFor(tenant).changeDraft({ supplier, lines, removeSkus });
      if (!result.ok) return toolError(`${result.error} The draft was not changed.`);
      return draftReply("Draft updated. It is not a purchase order yet: call submit_po_draft when the user confirms it.", result.draft);
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View the purchase-order draft",
      description: "Show the user's own purchase-order draft: the supplier and the SKU lines added so far. Use it before submitting.",
      inputSchema: z.object({}),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = await userStateFor(tenant).getDraft();
      return draftReply(draft ? "The current purchase-order draft:" : "There is no draft. Use add_to_po_draft to start one.", draft);
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear the purchase-order draft",
      description:
        "Throw away the user's purchase-order draft without ordering anything. Only when the user asks to cancel or start over. " +
        "Purchase orders already raised are not affected (a manager cancels those with cancel_purchase_order). The user " +
        "confirms first: the server asks them, or (in a client without forms) returns a confirmationToken to send back after their yes.",
      inputSchema: z.object({ confirmationToken: confirmationTokenField }),
      outputSchema: z.object({ cleared: z.boolean().optional(), ...confirmationOutput }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const state = userStateFor(tenant);
      const draft = await state.getDraft();
      if (!draft) return { content: [{ type: "text", text: "There was no draft to clear." }], structuredContent: { cleared: false } };
      const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
        tool: "clear_po_draft",
        args,
        summary: `This throws away your purchase-order draft${draft.supplier ? ` for ${draft.supplier}` : ""} with ${draft.lines.length} line(s).`,
        typeToConfirm: "CLEAR",
      });
      if (gate) return gate as never;
      const had = await state.clearDraft();
      return { content: [{ type: "text", text: had ? "The draft was cleared." : "There was no draft to clear." }], structuredContent: { cleared: had } };
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit the purchase-order draft",
      description:
        "Raise the user's purchase-order draft as a real purchase order, with the same checks as create_purchase_order, " +
        "then empty the draft. Use it when the user has a draft and says \"submit it\", \"raise it\" or \"send the order\". " +
        "Call it only after the user has seen the draft and agreed. If a SKU or the supplier is wrong, nothing is saved and " +
        "the draft stays, so it can be fixed with add_to_po_draft.",
      inputSchema: z.object({ note: noteField.optional().describe("An optional note for the supplier or the approver. Up to 500 characters.") }),
      outputSchema: poOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ note }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const state = userStateFor(tenant);
      const draft = await state.getDraft();
      if (!draft || draft.lines.length === 0) return toolError("The draft has no lines yet. Add some with add_to_po_draft first.");
      if (!draft.supplier) return toolError("The draft has no supplier yet. Set one with add_to_po_draft (`supplier`) first.");

      const result = await placePurchaseOrder(sql, tenant, draft.supplier, draft.lines, note);
      if ("isError" in result) return result;
      // Only now, with the order saved, is the draft emptied, and only if it
      // is still the version that was submitted.
      const cleared = await state.clearDraftIf(draft.version);
      if (!cleared) {
        result.content[0]!.text += "\nThe draft changed while it was being submitted, so it was kept. Check it with view_po_draft.";
      }
      return result;
    },
  );
}
