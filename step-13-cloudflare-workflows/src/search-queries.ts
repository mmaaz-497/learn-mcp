import type { Tx } from "./db";
// The .ts extension is deliberate. This file is imported from two places: the
// Worker, where Wrangler bundles it, and the eval script in scripts/, which
// Node runs directly. Node resolves a relative import only with its extension,
// and the bundler is happy either way. src/db.ts cannot be imported from Node
// at all (it imports `cloudflare:workers`), which is why these queries take a
// transaction rather than reaching for the database themselves.
import { toVectorLiteral } from "./embed.ts";

/**
 * The two searches, as plain queries over one transaction.
 *
 * They are kept apart from the tools in src/search.ts for one reason: the
 * question set in evals/ has to run exactly the search the tools run, from
 * Node, against the real model. Measuring a copy of the search would measure
 * nothing. So the queries live here, and both the tools and the eval call them.
 *
 * WHERE THE COMPANY COMES FROM. Each function takes a transaction that already
 * has the company set (forTenant does that from the verified token), and it
 * also filters on `org_id` itself. Two guards, not one, as everywhere else: the
 * filter is the intent, the policy is what saves us if a filter is forgotten. A
 * search that somehow ran with no company set finds zero passages, never the
 * closest match in another company's policy.
 *
 * WHY A THRESHOLD, AND WHAT IT CANNOT DO. Nearest-neighbour search always
 * returns something. Ask an off-topic question and it still hands back the
 * least unrelated passage, and a model shown a passage will usually answer from
 * it. The threshold is the cheap first guard against that.
 *
 * It is only the first guard, and the numbers say why. Measured with bge-m3 on
 * these documents (see NOTES.md):
 *
 *   questions the policies DO answer      0.536 to 0.794
 *   clearly off-topic ("capital of France")        0.273
 *   plausible but NOT covered                0.423 to 0.595
 *
 * The last two bands OVERLAP the first. "Can a customer pay in US dollars?" is
 * not in any of these documents, yet it scores 0.595, higher than the real
 * question "who signs off a bigger reduction than I can give?" at 0.536. So no
 * single cosine threshold can separate "answerable" from "sounds related but
 * isn't". Pretending otherwise is how a retrieval tool ends up citing a rule
 * that does not answer the question.
 *
 * 0.50 is the midpoint of the gap the question set actually leaves: the highest
 * score the set needs to reject is 0.464 ("how do I reset the password on my
 * email?", which at 0.40 was answered out of the returns policy) and the lowest
 * score it needs to keep is 0.536. It is a measured number, not a guess, and
 * `npm run eval:retrieval` is what keeps it honest.
 *
 * The SECOND guard is the tool's own instruction to the model, and it is not
 * optional: at any threshold, a question like the dollars one still scores
 * above a real one. A returned passage is a CANDIDATE, and if none of them
 * actually answers the question the model must say the policies do not cover
 * it. Missing a rule the company really wrote is worse than showing one extra
 * candidate the model is told to judge.
 *
 * The product threshold is higher because that gap was measured too: the eight
 * true needs score 0.595 to 0.770, while things the catalogue does not sell
 * (chairs, a fire extinguisher, a generator) score 0.423 to 0.567. At 0.50
 * every true hit is kept with at least 0.095 to spare and five of six misses
 * are dropped; the one that survives is "a laptop", which returns a USB cable
 * at 0.567, and the tool tells the model not to claim a product does something
 * its description does not say.
 */

export const POLICY_THRESHOLD = 0.5;
export const PRODUCT_THRESHOLD = 0.5;

/** Never more than three: enough to answer from, small in a model's context. */
export const MAX_HITS = 3;

export interface PolicyHit {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductHit {
  product: string;
  category: string;
  listPrice: string;
  description: string;
  similarity: number;
  /** How this product was found. Reported, so an answer can say which it was. */
  matchedBy: "code" | "meaning";
}

/** Rounded: a model does not need 17 digits, and they only waste context. */
function round(value: unknown): number {
  return Math.round(Number(value) * 1000) / 1000;
}

/**
 * The nearest passages to one question vector, for one company.
 *
 * `<=>` is cosine distance: 0 means the same direction, so smaller is closer.
 * It is reported as `1 - distance`, because "0.64 similar" reads the right way
 * round for a person and for a model, while "0.36 distant" does not.
 */
export async function searchPolicies(
  tx: Tx,
  orgId: string,
  questionVector: number[],
  limit = MAX_HITS,
): Promise<PolicyHit[]> {
  const vector = toVectorLiteral(questionVector);
  const rows = await tx`
    SELECT p.document_id                           AS document,
           d.title                                 AS title,
           p.line                                  AS line,
           p.content                               AS content,
           1 - (p.embedding <=> ${vector}::vector)  AS similarity
    FROM sales.policy_passages p
    JOIN sales.policy_documents d
      ON d.org_id = p.org_id AND d.document_id = p.document_id
    WHERE p.org_id = ${orgId}
    ORDER BY p.embedding <=> ${vector}::vector
    LIMIT ${limit}`;

  return rows.map((row) => ({
    document: row.document as string,
    title: row.title as string,
    line: row.line as number,
    content: row.content as string,
    similarity: round(row.similarity),
  }));
}

/**
 * Products whose description is closest in meaning to what was asked for.
 *
 * `description_embedding IS NOT NULL` is not a detail to skip: products loaded
 * in steps 05 to 07 have no description, and a product with no embedding cannot
 * be found by meaning. Without the condition Postgres sorts the NULLs last and
 * still returns them, as if they were matches with no score.
 */
export async function searchProducts(
  tx: Tx,
  orgId: string,
  questionVector: number[],
  limit = MAX_HITS,
): Promise<ProductHit[]> {
  const vector = toVectorLiteral(questionVector);
  const rows = await tx`
    SELECT p.name                                               AS product,
           c.name                                               AS category,
           p.list_price                                         AS list_price,
           p.description                                        AS description,
           1 - (p.description_embedding <=> ${vector}::vector)   AS similarity
    FROM sales.products p
    JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = ${orgId}
      AND p.description_embedding IS NOT NULL
    ORDER BY p.description_embedding <=> ${vector}::vector
    LIMIT ${limit}`;

  return rows.map((row) => ({
    product: row.product as string,
    category: row.category as string,
    listPrice: String(row.list_price),
    description: row.description as string,
    similarity: round(row.similarity),
    matchedBy: "meaning" as const,
  }));
}

/** Keeps only what clears the threshold, so a weak match is never shown. */
export function aboveThreshold<T extends { similarity: number }>(hits: T[], threshold: number): T[] {
  return hits.filter((hit) => hit.similarity >= threshold);
}

// ---------------------------------------------------------------------------
// Search by words, beside search by meaning (hybrid)
// ---------------------------------------------------------------------------

/**
 * WHY HYBRID SEARCH IS HERE, AND ONLY HERE.
 *
 * The question set measured it before any of this was written. Asked for
 * "LP-220", "PR-9" and "CD-410", search by meaning returned NOTHING above the
 * threshold for all three; a plain `ILIKE` on the product name found all three.
 *
 * The reason is worth understanding rather than working around. An embedding
 * model is trained on language, and a part number is not language: "LP-220" and
 * "LP-240" look almost identical to it and mean two different products, while
 * "LP-220" and "label printer" mean the same thing and look nothing alike. For
 * identifiers, matching characters is not a worse method, it is the right one.
 *
 * So the two methods are used for the two jobs, and nothing else changes: only
 * tokens that look like identifiers (they contain a digit) go to the word
 * search, so an ordinary question in prose produces no tokens and behaves
 * exactly as before. A code match is not a similarity judgement, so it is not
 * subject to the threshold, and it is reported as matchedBy: "code" rather than
 * dressed up with a score it did not earn.
 */

/** At most this many identifier-looking tokens, so one long query cannot fan out. */
const MAX_CODE_TOKENS = 3;

/**
 * The identifier-looking words in a question: a token with a digit in it, two
 * characters or more. "LP-220", "80mm" and "50x25" qualify; "printer" and "6"
 * do not, the second because a bare number matches far too much.
 */
export function codeTokens(text: string): string[] {
  const tokens = text.match(/[A-Za-z0-9][A-Za-z0-9/-]*/g) ?? [];
  const codes = tokens.filter((token) => token.length >= 2 && /\d/.test(token) && /[A-Za-z]|[-/]/.test(token));
  return [...new Set(codes.map((code) => code.toUpperCase()))].slice(0, MAX_CODE_TOKENS);
}

/** Products whose name contains one of these identifiers, for this company. */
export async function searchProductsByCode(
  tx: Tx,
  orgId: string,
  codes: string[],
  limit = MAX_HITS,
): Promise<ProductHit[]> {
  if (codes.length === 0) return [];
  // ILIKE with the code bound as a parameter: the caller's text never becomes
  // part of the statement, so a code containing % or _ matches literally once
  // it is escaped below.
  const patterns = codes.map((code) => `%${code.replaceAll(/[%_\\]/g, (ch) => `\\${ch}`)}%`);
  const rows = await tx`
    SELECT p.name         AS product,
           c.name         AS category,
           p.list_price   AS list_price,
           p.description  AS description
    FROM sales.products p
    JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = ${orgId}
      AND p.name ILIKE ANY (${patterns})
    ORDER BY p.name
    LIMIT ${limit}`;

  return rows.map((row) => ({
    product: row.product as string,
    category: row.category as string,
    listPrice: String(row.list_price),
    description: (row.description as string | null) ?? "",
    // A code match either matched or it did not; there is no degree of it, and
    // a made-up 1.0 would look like a similarity score that was computed.
    similarity: 1,
    matchedBy: "code" as const,
  }));
}

/**
 * What find_products actually runs: codes first, then meaning for the rest.
 *
 * Both the tool and the eval call this, so the measured number is the number
 * the tool produces.
 */
export async function findProductsHybrid(
  tx: Tx,
  orgId: string,
  need: string,
  needVector: number[],
  threshold = PRODUCT_THRESHOLD,
  limit = MAX_HITS,
): Promise<ProductHit[]> {
  const byCode = await searchProductsByCode(tx, orgId, codeTokens(need), limit);
  if (byCode.length >= limit) return byCode;

  const byMeaning = aboveThreshold(await searchProducts(tx, orgId, needVector, limit), threshold);
  const named = new Set(byCode.map((hit) => hit.product));
  return [...byCode, ...byMeaning.filter((hit) => !named.has(hit.product))].slice(0, limit);
}
