/**
 * Loads one company's sales policies, embeds them, and stores the passages.
 *
 *   npm run embed -- <org-id> --policies retailer
 *   npm run embed -- <org-id> --policies distributor --enterprise
 *   npm run embed -- <org-id> --policies retailer --prod
 *
 * Two policy sets live in policies/, and they disagree on purpose:
 *
 *   retailer     a shop counter. 10% discount cap, 14-day returns, 15-day credit.
 *   distributor  a wholesaler. 25% discount cap, 30-day returns, 45-day credit.
 *
 * That disagreement is the point of the step. "Can I give this customer 20
 * percent off?" has to be answered with the asking company's OWN rule, and two
 * companies whose documents happen to look alike would prove nothing.
 *
 * HOW THE AI BINDING WORKS FROM NODE. The embeddings model is a Worker binding,
 * not an HTTP endpoint we hold a key for, so this script asks Wrangler for a
 * proxy to the real bindings in wrangler.jsonc (`getPlatformProxy`). It is the
 * same `env.AI` the Worker gets, over your Wrangler login, so no extra token
 * has to be created or kept in .dev.vars.
 *
 * It writes as the CONNECTOR role, inside a transaction with the company set,
 * exactly as the server does. So this script is also a test: if row-level
 * security were wrong, the load would fail here rather than leak later.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { getPlatformProxy } from "wrangler";
import { type Embedder, embedderFor, toVectorLiteral } from "../src/embed.ts";
import { parseDocument } from "../src/passages.ts";
import { connectorUrl, fromDevVars, projectRoot, targetsProd } from "./db-url.ts";
import { SHARED, TENANT_DATABASES, tenantDatabase } from "./tenant-databases.ts";

const USAGE =
  "Usage: npm run embed -- <org-id> --policies <retailer|distributor> [--enterprise] [--prod]\n" +
  "       npm run embed -- <org-id> --products [--enterprise] [--prod]";

const orgId = process.argv[2];
const policiesIndex = process.argv.indexOf("--policies");
const policySet = policiesIndex === -1 ? undefined : process.argv[policiesIndex + 1];
const doProducts = process.argv.includes("--products");

if (!orgId || orgId.startsWith("--") || (!policySet && !doProducts)) {
  console.error(USAGE);
  process.exit(1);
}

let policyDir = "";
let files: string[] = [];
if (policySet) {
  policyDir = join(projectRoot, "policies", policySet);
  try {
    files = readdirSync(policyDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    console.error(`No policy set called "${policySet}". Look in policies/ for the folder names.`);
    process.exit(1);
  }
}

const target = process.argv.includes("--enterprise") ? tenantDatabase("enterprise") : SHARED;
console.log(
  `Loading ${policySet ? `the "${policySet}" policies` : "the product descriptions"} for ${orgId} ` +
    `into the ${target.label} database on the ${targetsProd() ? "PRODUCTION" : "dev"} branch.`,
);

// getPlatformProxy builds EVERY binding in wrangler.jsonc, not just the one we
// asked for, and it refuses to start unless each Hyperdrive binding has a local
// connection string. It looks for those under CLOUDFLARE_HYPERDRIVE_..., while
// `wrangler dev` reads WRANGLER_HYPERDRIVE_..., which is what .dev.vars holds.
// So the names are bridged here. This script never uses the Hyperdrive
// bindings: it opens its own connection as the connector role, below.
for (const db of TENANT_DATABASES) {
  const url = fromDevVars(db.localVar);
  if (url) process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${db.binding}`] ??= url;
}

// The real model unless EMBEDDINGS=test. getPlatformProxy reads wrangler.jsonc
// and .dev.vars, so it hands back the same bindings the deployed Worker has.
const platform = await getPlatformProxy<Env>();

// EMBEDDINGS is read from the SHELL here, not from platform.env.
//
// This line was wrong first, and the question set is what found it: the Worker
// reads EMBEDDINGS from its own env, and getPlatformProxy builds that env from
// wrangler.jsonc and .dev.vars, so a variable set on the command line was never
// in it. `EMBEDDINGS=test npm run embed` printed "test embedder" from
// process.env while quietly embedding with the real model. A log line that
// reports an intention rather than the thing that happened is worse than none.
const embed: Embedder = embedderFor({ AI: platform.env.AI, EMBEDDINGS: process.env.EMBEDDINGS });
console.log(process.env.EMBEDDINGS === "test" ? "Using the deterministic test embedder." : "Using Workers AI.");

const sql = postgres(connectorUrl(target), { max: 1, onnotice: () => {} });

try {
  for (const file of files) {
    // The filename is the document id, so a citation reads "discounts, line 3".
    const documentId = file.replace(/\.md$/, "");
    const parsed = parseDocument(readFileSync(join(policyDir, file), "utf8"), documentId);

    // Embed before opening the transaction. Embedding is a network call that
    // can take a second or two, and holding a database transaction open across
    // it would pin a connection for no reason.
    const vectors = await embed(parsed.passages.map((p) => p.content));

    await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
      // Replace the whole document: delete it and its passages cascade away,
      // then write this version. One transaction, so the company never sees a
      // document that is half old and half new.
      await tx`DELETE FROM sales.policy_documents WHERE document_id = ${documentId}`;
      await tx`INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by)
               VALUES (${orgId}, ${documentId}, ${parsed.title}, ${"npm run embed"})`;
      for (const [index, passage] of parsed.passages.entries()) {
        await tx`INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding)
                 VALUES (${orgId}, ${documentId}, ${passage.line}, ${passage.content},
                         ${toVectorLiteral(vectors[index] as number[])}::vector)`;
      }
    });

    console.log(`  ${documentId.padEnd(14)} "${parsed.title}" — ${parsed.passages.length} passages`);
  }

  if (doProducts) {
    // The catalogue descriptions, matched on the product name. The names are
    // Stockroom's own catalogue, so one file serves every company; the rows it
    // updates are each company's own copy of those products.
    const catalogue = JSON.parse(readFileSync(join(projectRoot, "catalogue", "product-descriptions.json"), "utf8")) as {
      descriptions: Record<string, string>;
    };
    const entries = Object.entries(catalogue.descriptions);
    const vectors = await embed(entries.map(([, description]) => description));

    const updated = await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
      const names: string[] = [];
      for (const [index, [name, description]] of entries.entries()) {
        // UPDATE, not INSERT: the products already exist from step 05. A name
        // this company does not sell simply updates no row, which is why the
        // result is counted rather than assumed.
        const rows = await tx`
          UPDATE sales.products
             SET description = ${description},
                 description_embedding = ${toVectorLiteral(vectors[index] as number[])}::vector
           WHERE org_id = ${orgId} AND name = ${name}
          RETURNING name`;
        if (rows.length > 0) names.push(name);
      }
      return names;
    });

    console.log(`  described ${updated.length} of ${entries.length} catalogue products`);
    const missing = entries.map(([name]) => name).filter((name) => !updated.includes(name));
    if (missing.length > 0) console.log(`  not in this company's catalogue: ${missing.join(", ")}`);
  }

  // Read it back as the company, the way a tool would, so the run ends with
  // proof that the rows are reachable under row-level security and not just
  // that the INSERTs returned no error.
  const stored = await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    const passages = await tx`SELECT document_id, count(*)::int AS passages
                                FROM sales.policy_passages GROUP BY document_id ORDER BY document_id`;
    const [products] = await tx`SELECT count(*)::int AS described
                                  FROM sales.products WHERE description_embedding IS NOT NULL`;
    return { passages, described: products?.described as number };
  });
  console.log(
    `\nStored for ${orgId}:`,
    Object.fromEntries(stored.passages.map((r) => [r.document_id, r.passages])),
    `| products with an embedding: ${stored.described}`,
  );
} finally {
  await sql.end();
  await platform.dispose();
}
