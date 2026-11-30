/**
 * Measures retrieval against the fixed question set in evals/retrieval.json.
 *
 *   npm run eval:retrieval                  the real model (bge-m3 on Workers AI)
 *   EMBEDDINGS=test npm run eval:retrieval  the deterministic embedder, for CI
 *   npm run eval:retrieval -- --codes       also compare search by words on product codes
 *
 * WHY THIS EXISTS. Retrieval has no compiler. Reword a passage, change the
 * splitting, swap the model, nudge the threshold, and nothing fails: the
 * searches still return three passages and the model still writes a confident
 * answer. The only way to know whether a change made retrieval better or worse
 * is to ask the same questions every time and count (book lesson 19.16).
 *
 * Two numbers are reported:
 *
 *   found in the top three  of the questions the policies DO answer, how many
 *                           returned the expected rule among the top three.
 *   abstentions             of the questions they do NOT answer, how many
 *                           correctly returned nothing above the threshold.
 *
 * One number alone is easy to cheat. Drop the threshold to zero and abstentions
 * go to zero while "found" looks perfect; raise it and the opposite happens.
 * Both have to hold.
 *
 * It runs the SAME functions the tools run (src/search-queries.ts), as the
 * connector role, inside a transaction with the company set. Measuring a copy
 * of the search would measure the copy.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { getPlatformProxy } from "wrangler";
import { type Embedder, embedderFor } from "../src/embed.ts";
import {
  MAX_HITS,
  POLICY_THRESHOLD,
  PRODUCT_THRESHOLD,
  aboveThreshold,
  findProductsHybrid,
  searchPolicies,
  searchProducts,
} from "../src/search-queries.ts";
import { connectorUrl, fromDevVars, projectRoot, targetsProd } from "./db-url.ts";
import { SHARED, TENANT_DATABASES } from "./tenant-databases.ts";

interface Expectation {
  document: string;
  line: number;
}
interface Question {
  ask: string;
  expect: Expectation | "abstain";
}
interface EvalSet {
  model: string;
  testEmbedderThresholds: { policy: number; product: number };
  baselines: Record<string, { foundInTopThree: number; abstentions: number }>;
  companies: { orgId: string; policies: string; questions: Question[] }[];
  productCodes: { ask: string; expect: string }[];
}

const set = JSON.parse(readFileSync(join(projectRoot, "evals", "retrieval.json"), "utf8")) as EvalSet;
const useTestEmbedder = process.env.EMBEDDINGS === "test";
const withCodes = process.argv.includes("--codes");

// The real model's thresholds come from the code the tools use, so the eval can
// never pass against numbers the server does not actually apply. The test
// embedder's are in the JSON: its similarities are lexical, so bge-m3's
// thresholds mean nothing to it, and they exist for CI alone.
const policyThreshold = useTestEmbedder ? set.testEmbedderThresholds.policy : POLICY_THRESHOLD;
const productThreshold = useTestEmbedder ? set.testEmbedderThresholds.product : PRODUCT_THRESHOLD;
const baselineKey = useTestEmbedder ? "test" : set.model;
const baseline = set.baselines[baselineKey];
if (!baseline) throw new Error(`No baseline in evals/retrieval.json for "${baselineKey}".`);

// getPlatformProxy builds every binding in wrangler.jsonc and insists each
// Hyperdrive one has a local connection string, under a different variable name
// from the one .dev.vars holds. Same bridge as scripts/embed.ts.
for (const db of TENANT_DATABASES) {
  const url = fromDevVars(db.localVar);
  if (url) process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}`] ??= url;
}

const platform = await getPlatformProxy<Env>();
// EMBEDDINGS comes from the shell, not from platform.env: see the comment in
// scripts/embed.ts for the bug that taught us the difference.
const embed: Embedder = embedderFor({ AI: platform.env.AI, EMBEDDINGS: process.env.EMBEDDINGS });
const sql = postgres(connectorUrl(SHARED), { max: 1, onnotice: () => {} });

/**
 * Which company's rows to measure.
 *
 * A passage holds ONE vector, from whichever model embedded it, so the real
 * model's rows and the test embedder's cannot be the same rows. The test
 * embedder therefore measures its own pair of companies, loaded with
 * `EMBEDDINGS=test npm run embed -- <orgId>-test ...`, which is what CI does.
 * Searching bge-m3's passages with test-embedder questions would score near
 * zero and look like a catastrophic regression that was only a mix-up.
 */
const companyFor = (orgId: string) => (useTestEmbedder ? `${orgId}-test` : orgId);

/** One transaction belonging to one company, exactly as the server does it. */
function forTenant<T>(orgId: string, work: (tx: never) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    return work(tx as never);
  }) as Promise<T>;
}

console.log(
  `Retrieval question set: ${useTestEmbedder ? "deterministic test embedder" : set.model} on the ` +
    `${targetsProd() ? "PRODUCTION" : "dev"} branch. Thresholds: policy ${policyThreshold}, product ${productThreshold}.`,
);

let answerable = 0;
let found = 0;
let shouldAbstain = 0;
let abstained = 0;

try {
  for (const company of set.companies) {
    const orgId = companyFor(company.orgId);
    console.log(`\n[${orgId} — "${company.policies}" policies]`);
    for (const question of company.questions) {
      const [vector] = await embed([question.ask]);
      const hits = await forTenant(orgId, (tx) => searchPolicies(tx, orgId, vector as number[], MAX_HITS));
      const kept = aboveThreshold(hits, policyThreshold);
      const best = hits[0]?.similarity ?? 0;

      if (question.expect === "abstain") {
        shouldAbstain++;
        const ok = kept.length === 0;
        if (ok) abstained++;
        const shown = kept[0] ? ` returned ${kept[0].document}:${kept[0].line}` : "";
        console.log(`  ${ok ? "ABSTAIN  " : "ANSWERED "} best ${best.toFixed(3)}  ${question.ask}${shown}`);
        continue;
      }

      answerable++;
      const rank = kept.findIndex((hit) => hit.document === question.expect.document && hit.line === question.expect.line);
      if (rank !== -1) found++;
      // The rank matters as well as the hit. A rule that slips from first to
      // third is a warning that the next change will lose it altogether.
      const where = rank === -1 ? "MISSED   " : `#${rank + 1}       `;
      console.log(
        `  ${where} best ${best.toFixed(3)}  ${question.ask}\n` +
          `             want ${question.expect.document}:${question.expect.line}  ` +
          `got ${kept.map((h) => `${h.document}:${h.line}(${h.similarity.toFixed(3)})`).join(" ") || "nothing above the threshold"}`,
      );
    }
  }

  // Search by words, beside search by meaning, on product codes. Embeddings are
  // trained on language, and "LP-220" is not language: it is an identifier, and
  // two codes that differ by one character mean two different products.
  if (withCodes) {
    console.log("\n[product codes: by meaning alone, then what find_products does]");
    const orgId = companyFor(set.companies[0]?.orgId as string);
    for (const code of set.productCodes) {
      const [vector] = await embed([code.ask]);
      // Meaning alone, which is what this comparison exists to show.
      const byMeaning = aboveThreshold(
        await forTenant(orgId, (tx) => searchProducts(tx, orgId, vector as number[], MAX_HITS)),
        productThreshold,
      );
      // And the hybrid the tool actually runs.
      const hybrid = await forTenant(orgId, (tx) =>
        findProductsHybrid(tx, orgId, code.ask, vector as number[], productThreshold, MAX_HITS),
      );

      const meaningTop = byMeaning[0]?.product ?? "nothing above the threshold";
      const hybridTop = hybrid[0]?.product ?? "nothing";
      console.log(
        `  ${code.ask.padEnd(8)} want ${code.expect}\n` +
          `           by meaning only: ${meaningTop === code.expect ? "ok " : "NO "} ${meaningTop}\n` +
          `           find_products:   ${hybridTop === code.expect ? "ok " : "NO "} ${hybridTop}` +
          `${hybrid[0] ? ` (matched by ${hybrid[0].matchedBy})` : ""}`,
      );
    }
  }

  console.log(
    `\nfound in the top three: ${found}/${answerable} (baseline ${baseline.foundInTopThree})\n` +
      `abstentions:            ${abstained}/${shouldAbstain} (baseline ${baseline.abstentions})`,
  );

  // CI fails when either number DROPS. Not when it changes: a question set that
  // has to be updated every time something improves stops being run.
  const failures: string[] = [];
  if (found < baseline.foundInTopThree) {
    failures.push(`found in the top three fell from ${baseline.foundInTopThree} to ${found}`);
  }
  if (abstained < baseline.abstentions) {
    failures.push(`abstentions fell from ${baseline.abstentions} to ${abstained}`);
  }
  if (failures.length > 0) {
    console.error(`\nRETRIEVAL GOT WORSE: ${failures.join("; ")}.`);
    console.error("Fix it, or change the baseline in evals/retrieval.json deliberately and say why in NOTES.md.");
    process.exitCode = 1;
  } else if (found > baseline.foundInTopThree || abstained > baseline.abstentions) {
    console.log("\nBetter than the baseline. Raise it in evals/retrieval.json so the gain cannot be lost quietly.");
  } else {
    console.log("\nRetrieval is at its baseline.");
  }
} finally {
  await sql.end();
  await platform.dispose();
}
