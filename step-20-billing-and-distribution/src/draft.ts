import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Sql, forTenant } from "./db";
import { readSettings } from "./company";
import { emitOrderEvents, monthTotal } from "./events";
import { type NewOrderLine, OrderError, createOrder } from "./orders";
import type { Tenant } from "./tenant";
import { asText, toolError } from "./tool-result";
import { isRealDate } from "./validation";
import { type ConfirmContext, confirmFirst, confirmationOutput, confirmationTokenField } from "./confirm";
import { type Draft, MAX_DRAFT_LINES, MAX_LINE_QUANTITY, checkWriteLimit, userStateFor } from "./user-state";

/*
 * DRAFT ORDERS (step 11).
 *
 * A rep rarely has the whole order in one sentence: "start an order for
 * Karachi Foods", then "add 10 LP-220", then "and 5 of the labels", then
 * "send it". The draft lives in the rep's own UserState Durable Object
 * between those messages, and only submit_draft writes to Neon.
 *
 * None of these tools takes a user or company id: the object is chosen from
 * the verified tenant by userStateFor().
 */

/**
 * Saves one order in Neon. Shared by create_order and submit_draft, so both
 * apply the same checks and give the same errors.
 */
export async function placeOrder(
  sql: Sql,
  tenant: Tenant,
  customerRef: string,
  orderDate: string,
  lines: NewOrderLine[],
  note?: string,
) {
  const orgId = tenant.orgId;
  const duplicates = lines.map((line) => line.product).filter((name, i, all) => all.indexOf(name) !== i);
  if (duplicates.length > 0) {
    return toolError(
      `Each product may appear only once in an order. Repeated: ${[...new Set(duplicates)].join(", ")}. Add the quantities together instead.`,
    );
  }
  try {
    // Step 15: the month's total is read in the SAME transaction, so it
    // already includes this order.
    const { order, total } = await forTenant(sql, orgId, async (tx) => {
      const order = await createOrder(tx, orgId, customerRef, orderDate, lines, undefined, note);
      return { order, total: await monthTotal(tx, orgId, order.orderDate) };
    });
    // Step 15: only after the commit, so an event never describes an order
    // that was rolled back. It goes to a queue, so this costs one quick send.
    const { settings } = await readSettings(sql, tenant);
    await emitOrderEvents(tenant, order, total, settings);
    return {
      content: [
        {
          type: "text" as const,
          text: `Created order ${order.orderRef} for ${order.customer}: ${order.lines} line(s), total ${order.total}.`,
        },
      ],
      structuredContent: order,
    };
  } catch (error) {
    // A validation problem the caller can fix. Anything else is a real fault
    // and is left to throw, so it is not reported as a tool result.
    if (error instanceof OrderError) return toolError(error.message);
    throw error;
  }
}

const draftOutput = z.object({
  customer: z.string().nullable(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
  updatedAt: z.string().nullable(),
});

/** The draft as the model sees it: no internal version number. */
function show(draft: Draft | null) {
  return { customer: draft?.customer ?? null, lines: draft?.lines ?? [], updatedAt: draft?.updatedAt ?? null };
}

function draftReply(summary: string, draft: Draft | null) {
  const shown = show(draft);
  return { content: [{ type: "text" as const, text: `${summary}\n${asText(shown)}` }], structuredContent: shown };
}

const productName = z.string().trim().min(1).max(200);

export function registerDraftTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Start or build an order in the conversation. Use this when the user starts an order (\"start an order for Karachi Foods\") " +
        "or adds to one (\"add 10 of the LP-220\", \"5 more\"), even if the customer or products are not all known yet. " +
        "Sets the customer and adds product lines to the user's own draft order, which is kept between messages " +
        "(for up to 24 hours after its last change). Adding a product that is already in the draft adds the quantities together. " +
        "Use removeProducts to take a product out. When the user gives the whole order in one message, use create_order; " +
        "open the order form only if they ask for a form. Nothing is saved as an order until submit_draft.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .max(254)
          .optional()
          .describe('The customer, by name ("Karachi Foods") or email. Replaces any customer already in the draft.'),
        lines: z
          .array(
            z.object({
              product: productName.describe("The product's exact name."),
              quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).describe(`Units to add, 1 to ${MAX_LINE_QUANTITY}.`),
            }),
          )
          .max(MAX_DRAFT_LINES)
          .optional()
          .describe("Products to add."),
        removeProducts: z.array(productName).max(MAX_DRAFT_LINES).optional().describe("Exact product names to take out of the draft."),
      }),
      outputSchema: draftOutput,
      // It changes the draft, but removes nothing the user has not asked to
      // remove, and adding twice adds twice, so it is not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, lines, removeProducts }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!customer && !lines?.length && !removeProducts?.length) {
        return toolError("Say what to change: a `customer`, `lines` to add, or `removeProducts`.");
      }
      const result = await userStateFor(tenant).changeDraft({ customer, lines, removeProducts });
      if (!result.ok) return toolError(`${result.error} The draft was not changed.`);
      return draftReply("Draft updated. It is not an order yet: call submit_draft when the user confirms it.", result.draft);
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the user's own draft order: the customer and the product lines added so far. " +
        "Use this before submitting, or when the user asks ONLY about their order so far. When the question also " +
        "asks about sales, customers, imports or reports, use show_sales_dashboard with the draft panel instead.",
      inputSchema: z.object({}),
      outputSchema: draftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = await userStateFor(tenant).getDraft();
      return draftReply(draft ? "The current draft order:" : "There is no draft order. Use add_to_draft to start one.", draft);
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the user's draft order without saving it. Use this only when the user asks to cancel or start over. " +
        "Orders already submitted are not affected. The user must confirm first: the server asks them, or (in a client " +
        "without forms) returns a confirmationToken to send back after their yes.",
      inputSchema: z.object({ confirmationToken: confirmationTokenField }),
      outputSchema: z.object({ cleared: z.boolean().optional(), ...confirmationOutput }),
      // It deletes the draft, which cannot be brought back. Clearing twice
      // leaves the same empty result, so it is idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const state = userStateFor(tenant);
      const draft = await state.getDraft();
      if (!draft) {
        return { content: [{ type: "text", text: "There was no draft order to clear." }], structuredContent: { cleared: false } };
      }
      // Step 16: throwing a draft away cannot be undone, so the user confirms
      // first. Only asked when there IS something to lose.
      const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
        tool: "clear_draft",
        args,
        summary:
          `This throws away your draft order` +
          (draft.customer ? ` for ${draft.customer}` : "") +
          ` with ${draft.lines.length} product line(s).`,
        typeToConfirm: "CLEAR",
      });
      if (gate) return gate as never;
      const had = await state.clearDraft();
      return {
        content: [{ type: "text", text: had ? "The draft order was cleared." : "There was no draft order to clear." }],
        structuredContent: { cleared: had },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Save the user's draft order as a real order, with the same checks as create_order, then empty the draft. " +
        "When the user has a draft and says \"submit it\", \"place it\", \"send it\" or \"confirm the order\", this is the tool, " +
        "even if an order form is also on screen: the form is separate and has its own Save button. " +
        "Call this only after the user has seen the draft and confirmed it. " +
        "If a customer or product is wrong, nothing is saved and the draft stays as it is, so it can be fixed with add_to_draft.",
      inputSchema: z.object({
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD.")
          .refine(isRealDate, "That is not a real calendar date.")
          .optional()
          .describe("The date of the order, as YYYY-MM-DD. Defaults to today (UTC)."),
      }),
      outputSchema: z.object({
        orderRef: z.string(),
        orderDate: z.string(),
        customer: z.string(),
        lines: z.number(),
        total: z.number(),
      }),
      // It adds an order and removes nothing. Not idempotent: once the draft is
      // emptied, a second call has nothing to submit, but a retry before that
      // would record a second order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ orderDate }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      const state = userStateFor(tenant);
      const draft = await state.getDraft();
      if (!draft || draft.lines.length === 0) {
        return toolError("The draft has no products yet. Add some with add_to_draft first.");
      }
      if (!draft.customer) {
        return toolError("The draft has no customer yet. Set one with add_to_draft (`customer`) first.");
      }

      const result = await placeOrder(sql, tenant, draft.customer, orderDate ?? new Date().toISOString().slice(0, 10), draft.lines);
      if ("isError" in result) return result;

      // Only now, with the order saved, is the draft emptied. If saving had
      // failed, the user would still have their draft to fix.
      const cleared = await state.clearDraftIf(draft.version);
      if (!cleared) {
        result.content[0]!.text +=
          "\nThe draft was changed while it was being submitted, so it was kept. Show it with view_draft: it may still hold lines that are already in this order.";
      }
      return result;
    },
  );
}
