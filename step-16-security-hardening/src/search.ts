import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Sql, forTenant } from "./db";
import { type Embedder, EmbeddingError, toVectorLiteral } from "./embed";
import { DocumentFormatError, MAX_PASSAGES, parseDocument } from "./passages";
import {
  POLICY_THRESHOLD,
  PRODUCT_THRESHOLD,
  aboveThreshold,
  findProductsHybrid,
  searchPolicies,
} from "./search-queries";
import type { Tenant } from "./tenant";
import { asText, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { type ConfirmContext, confirmFirst, confirmationOutput, confirmationTokenField } from "./confirm";

/**
 * The two read-only search tools. The queries they run, and the thresholds they
 * apply, are in src/search-queries.ts, so the question set in evals/ can run
 * the same search the tools run rather than a copy of it.
 *
 * Neither tool takes a company. Every query runs inside forTenant() with the
 * company from the verified token, so row-level security confines the search to
 * that company's rows.
 */

const question = z
  .string()
  .trim()
  .min(3, "Ask a question of at least a few words.")
  .max(500, "Keep the question under 500 characters; ask one thing at a time.")
  .describe('The question in the user\'s own words, for example "can I give a new customer 20 percent off?".');

/**
 * What the model is told when nothing is close enough.
 *
 * It is written as an instruction, not as an empty result, because a model
 * handed nothing tends to try again more broadly or to answer from its own
 * memory of how discounts usually work. That is the confident wrong answer this
 * whole step exists to prevent, so the tool says in words what to do instead.
 */
const ADMIN_ONLY = (tool: string, role: string) =>
  `Forbidden (403): only company admins can use ${tool}. Your role is ${role}. Ask a company admin to do it.`;

/**
 * The biggest document the tool accepts, in characters.
 *
 * There are three reasons for a limit, and only the first is about cost. A
 * model asked to "add our returns policy" may paste a whole handbook, which
 * would be embedded rule by rule and bill for all of it. A document that large
 * is also almost certainly the wrong shape: policies are replaced as a unit, so
 * a handbook belongs in several documents, each replaceable on its own. And a
 * tool with no limit has its limit decided by whatever fails first, which here
 * would be a request timeout halfway through embedding.
 */
const MAX_DOCUMENT_CHARS = 12_000;

const POLICY_ABSTENTION =
  "Your company's sales policies do not cover this question. Tell the user that plainly, do not answer from " +
  "general knowledge and do not guess a number, and suggest they ask a company admin or their manager.";

const PRODUCT_ABSTENTION =
  "No product in your company's catalogue is a close match for that description. Tell the user plainly that " +
  "nothing in the catalogue fits, and do not name a product that is not in the results.";

export function registerSearchTools(server: McpServer, tenant: Tenant, sql: Sql, embed: Embedder): void {
  const orgId = tenant.orgId;

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the sales policies",
      // Step 10: the HOW ("always cite the document and line, abstain rather
      // than stretch the closest rule") moved into the monthly-sales-review
      // skill and is still repeated in this tool's own result text, where it
      // is read next to the passages. A description is read once, when the
      // tools are listed, so it says what the tool does and when to pick it.
      description:
        "Answer a question from your company's own written sales policies (discounts, returns, credit terms) " +
        "by meaning rather than by matching words, so the question can be asked in the user's own words. " +
        "Returns up to three candidate passages, each with the document and the line number it came from; " +
        "abstained is true when nothing was close enough to answer from. " +
        "Use this for rules; use answer_business_question for numbers, and get_company_playbook for the " +
        "company's sales targets and who signs off an order.",
      inputSchema: z.object({ question }),
      outputSchema: z.object({
        question: z.string(),
        abstained: z.boolean(),
        threshold: z.number(),
        passages: z.array(
          z.object({
            document: z.string(),
            title: z.string(),
            line: z.number(),
            content: z.string(),
            similarity: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const [vector] = await embed([question]);
      if (!vector) return toolError("The question could not be prepared for searching. Try again.");

      const hits = await forTenant(sql, orgId, (tx) => searchPolicies(tx, orgId, vector));
      const kept = aboveThreshold(hits, POLICY_THRESHOLD);

      if (kept.length === 0) {
        // Not a tool error. The search worked, and "not covered" is the honest
        // answer; an error would invite the model to retry instead of saying so.
        return {
          content: [{ type: "text", text: POLICY_ABSTENTION }],
          structuredContent: { question, abstained: true, threshold: POLICY_THRESHOLD, passages: [] },
        };
      }

      return {
        content: [
          {
            type: "text",
            // The reminder is repeated on every result, not only in the tool
            // description, because the description is read once when the tools
            // are listed and this text is read with the passages themselves.
            text:
              `${kept.length} candidate passage(s) from your company's policies. Cite the document and line you use. ` +
              "If none of these actually answers the question, say the policies do not cover it. " +
              // Step 16: the passages appear ONLY inside the untrusted block.
              // They used to be printed once more as plain lines above it,
              // where a rule's text sat outside the block and read like ours.
              "Each passage below has its document, line and text.\n" +
              asText(kept),
          },
        ],
        structuredContent: { question, abstained: false, threshold: POLICY_THRESHOLD, passages: kept },
      };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Find products in your company's catalogue by what they are FOR, searching their descriptions by meaning: " +
        '"something to put prices on the shelves" finds the label printer. ' +
        'A part number in the question ("LP-220") is matched against the product name instead, exactly. ' +
        "Returns up to three products with their category, list price and description; abstained is true when " +
        "nothing in the catalogue was a close enough match. " +
        "Use list_orders or get_sales_summary for what has been sold; this tool searches the catalogue.",
      inputSchema: z.object({
        need: question.describe('What the product should do, for example "we need to count stock in the aisles".'),
      }),
      outputSchema: z.object({
        need: z.string(),
        abstained: z.boolean(),
        threshold: z.number(),
        products: z.array(
          z.object({
            product: z.string(),
            category: z.string(),
            listPrice: z.string(),
            description: z.string(),
            similarity: z.number(),
            matchedBy: z.enum(["code", "meaning"]),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ need }) => {
      const [vector] = await embed([need]);
      if (!vector) return toolError("That description could not be prepared for searching. Try again.");

      // Hybrid: a part number is matched by characters, everything else by
      // meaning. findProductsHybrid applies the threshold to the meaning half
      // only, because a code match is not a similarity judgement.
      const kept = await forTenant(sql, orgId, (tx) =>
        findProductsHybrid(tx, orgId, need, vector, PRODUCT_THRESHOLD),
      );

      if (kept.length === 0) {
        return {
          content: [{ type: "text", text: PRODUCT_ABSTENTION }],
          structuredContent: { need, abstained: true, threshold: PRODUCT_THRESHOLD, products: [] },
        };
      }

      return {
        content: [
          {
            type: "text",
            // The guardrail that used to sit in this tool's description. It
            // lives here now, with the products themselves, for the same
            // reason as in search_sales_policy: this text is read on every
            // call, a description only when the tools are listed.
            text:
              `${kept.length} product(s) in your catalogue. Name only these, and do not claim a product does ` +
              "something its own description does not say; if none of them actually fits, say the catalogue has " +
              // Step 16: descriptions only inside the untrusted block (see search_sales_policy).
              `nothing for it.\n${asText(kept)}`,
          },
        ],
        structuredContent: { need, abstained: false, threshold: PRODUCT_THRESHOLD, products: kept },
      };
    },
  );

  // ---- add_policy_document: the only tool in this step that writes ----
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add one of your company's sales policy documents, or replace the version already stored, so " +
        "search_sales_policy can answer from it. Only company admins can use this tool. " +
        "The document is written as a title line starting with # and then one numbered rule per line " +
        '("1. A customer may be given up to 10 percent off."), because each rule is stored on its own and ' +
        "cited by its number. The whole document is REPLACED: every rule that should remain must be included, " +
        "and the rules must be numbered from 1 with none missing. " +
        "Use search_sales_policy to read what is already stored before replacing it. " +
        "Replacing a document that already exists must be confirmed by the admin: the server asks them to type the " +
        "document's name, or (in a client without forms) returns a confirmationToken to send back after their yes.",
      inputSchema: z.object({
        document: z
          .string()
          .trim()
          .regex(
            /^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/,
            "Use a short lower-case name with dashes, like \"discounts\" or \"credit-terms\".",
          )
          .describe('The document\'s short name, which appears in every citation: "discounts", "returns".'),
        text: z
          .string()
          .min(10, "The document is empty.")
          .max(
            MAX_DOCUMENT_CHARS,
            `Keep a document under ${MAX_DOCUMENT_CHARS} characters and at most ${MAX_PASSAGES} rules; ` +
              "split a longer one into separate documents.",
          )
          .describe("The whole document: a # title line, then one numbered rule per line."),
        confirmationToken: confirmationTokenField,
      }),
      outputSchema: z.object({
        document: z.string().optional(),
        title: z.string().optional(),
        rulesStored: z.number().optional(),
        rulesReplaced: z.number().optional(),
        ...confirmationOutput,
      }),
      // Not read-only, and destructive: storing a document throws away the
      // version that was there, so the host should confirm before running it.
      // Idempotent, though: sending the same text twice leaves the same rows.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { document, text } = args;
      // Step 11: the rate limit comes first, so refused calls count too.
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return toolError(ADMIN_ONLY("add_policy_document", tenant.role));

      // Parse before embedding. Embedding costs money and takes a second; a
      // document that cannot be split into citable rules is rejected first.
      let parsed: ReturnType<typeof parseDocument>;
      try {
        parsed = parseDocument(text, document);
      } catch (error) {
        if (error instanceof DocumentFormatError) return toolError(error.message);
        throw error;
      }

      // Step 16: a NEW document destroys nothing. Replacing one throws the old
      // version away, so that needs the admin's typed confirmation first, and
      // it is asked before embedding, which costs money.
      const [existing] = await forTenant(sql, tenant.orgId, (tx) => tx`
        SELECT count(*)::int AS rules FROM sales.policy_passages
        WHERE org_id = ${tenant.orgId} AND document_id = ${document}`);
      const existingRules = (existing?.rules as number | undefined) ?? 0;
      if (existingRules > 0) {
        const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
          tool: "add_policy_document",
          args,
          summary:
            `This replaces your "${document}" policy, which has ${existingRules} rule(s), ` +
            `with the new version of ${parsed.passages.length} rule(s). The old rules are deleted.`,
          typeToConfirm: document,
        });
        if (gate) return gate as never;
      }

      let vectors: number[][];
      try {
        vectors = await embed(parsed.passages.map((passage) => passage.content));
      } catch (error) {
        if (error instanceof EmbeddingError) {
          // The model's own message would mean nothing to a user, and nothing
          // is stored, so the recoverable advice is to try again.
          console.error(`embedding failed for org ${tenant.orgId}, document ${document}: ${error.message}`);
          return toolError(
            "The document could not be prepared for searching, so nothing was stored. " +
              "The previous version is untouched. Try again.",
          );
        }
        throw error;
      }

      // One transaction for the whole replacement. Deleting the document
      // cascades its old passages away, and the new ones go in beside it, so
      // the company is never searching a document that is half old and half
      // new. If any statement fails, the old version is still there.
      const rulesReplaced = await forTenant(sql, tenant.orgId, async (tx) => {
        const [previous] = await tx`
          SELECT count(*)::int AS rules FROM sales.policy_passages WHERE org_id = ${tenant.orgId}
            AND document_id = ${document}`;
        await tx`DELETE FROM sales.policy_documents WHERE org_id = ${tenant.orgId} AND document_id = ${document}`;
        await tx`INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by)
                 VALUES (${tenant.orgId}, ${document}, ${parsed.title}, ${tenant.userId})`;
        for (const [index, passage] of parsed.passages.entries()) {
          await tx`INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding)
                   VALUES (${tenant.orgId}, ${document}, ${passage.line}, ${passage.content},
                           ${toVectorLiteral(vectors[index] as number[])}::vector)`;
        }
        return (previous?.rules as number) ?? 0;
      });

      const replaced = rulesReplaced > 0 ? ` It replaced the previous version, which had ${rulesReplaced} rule(s).` : "";
      return {
        content: [
          {
            type: "text",
            text:
              `Stored "${parsed.title}" as ${document}, with ${parsed.passages.length} rule(s), ` +
              `searchable by meaning for your company.${replaced}`,
          },
        ],
        structuredContent: {
          document,
          title: parsed.title,
          rulesStored: parsed.passages.length,
          rulesReplaced,
        },
      };
    },
  );
}
