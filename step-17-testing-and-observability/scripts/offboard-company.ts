/**
 * Removes one company's rows from one tenant database, and proves none are left.
 *
 * WHY THIS EXISTS. Every step's Neon branch is made from the previous step's,
 * so it arrives carrying the previous step's companies. In the SHARED database
 * that is harmless: many companies live there by design, row-level security
 * keeps them apart, and a company that exists only in an older step's D1 can
 * never be named by a token from this one. In the ENTERPRISE database it is
 * not harmless: that database promises to hold exactly one company. Step 09
 * found 747 rows of step 08's enterprise company there, at seed time, and its
 * notes asked for this to become part of the checklist. This is that.
 *
 *   npm run offboard:company -- --enterprise [--prod]
 *       Lists which companies have rows in that database, and how many.
 *       Read-only. Use it to find the id to remove.
 *
 *   npm run offboard:company -- <org-id> --enterprise [--prod]
 *       DRY RUN: counts that company's rows, table by table. Changes nothing.
 *
 *   npm run offboard:company -- <org-id> --enterprise [--prod] --yes
 *       Deletes them, then checks as the owner that none are left.
 *
 * Leave out --enterprise to act on the shared database instead.
 *
 * HOW IT DELETES. As the CONNECTOR role, with app.tenant_id set to the company
 * being removed, exactly as a tool would (book lesson 19.11). Row-level
 * security then confines every DELETE to that one company: a typo in the id
 * deletes nothing rather than someone else's data, and no statement here
 * needs, or has, an org_id filter to get right.
 *
 * HOW IT CHECKS. As the OWNER, the only role that sees every company at once
 * (it has BYPASSRLS). "Zero rows left" is only a proof when it is counted by
 * someone who could have seen them.
 */
import postgres from "postgres";
import { connectorUrl, ownerUrl, targetsProd } from "./db-url.ts";
import { SHARED, tenantDatabase, withDatabase } from "./tenant-databases.ts";

/**
 * Every business table, children first, so no foreign key ever points at a row
 * that is already gone. Keep it in step with the migrations and with
 * RLS_TABLES in test/node/helpers.ts: a table missing here would be left
 * behind, and the owner's check below would say so.
 */
const TABLES = [
  // Step 13: the year-end reports (nothing points at them).
  "reports",
  // Step 12: an import's rows and batches before the import itself.
  "import_rows",
  "import_batches",
  "imports",
  "policy_passages",
  "policy_documents",
  "order_items",
  "orders",
  "products",
  "categories",
  "customers",
  "company_settings",
  "company_playbook",
] as const;

/**
 * Step 16: the two APPEND-ONLY logs. The connector role may add and read their
 * rows but never delete one (migration 0014), so that a compromised Worker
 * cannot erase its own trail. Removing a whole company is an admin operation,
 * not something the app does, so these rows are deleted by the OWNER, with an
 * explicit org_id filter: the owner bypasses row-level security, so here the
 * filter is the only thing that confines the DELETE to one company.
 */
const APPEND_ONLY = ["audit_log", "events"] as const;

const args = process.argv.slice(2);
const orgId = args.find((a) => !a.startsWith("-") && a !== "prod");
const confirmed = args.includes("--yes");
const target = args.includes("--enterprise") ? tenantDatabase("enterprise") : SHARED;
const where = `the ${target.label} database on the ${targetsProd() ? "PRODUCTION" : "dev"} branch`;

const owner = postgres(withDatabase(ownerUrl(), target.database), { max: 1, onnotice: () => {} });

/** Rows per company across every table, counted by the owner, who sees them all. */
async function rowsByCompany(): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const table of [...TABLES, ...APPEND_ONLY]) {
    // The table name is from the constant lists above, never from input.
    const rows = await owner.unsafe(`SELECT org_id, count(*)::int AS n FROM sales.${table} GROUP BY org_id`);
    for (const row of rows) counts.set(row.org_id as string, (counts.get(row.org_id as string) ?? 0) + (row.n as number));
  }
  return counts;
}

try {
  if (!orgId) {
    // ---- List mode: who is in here? ----
    const counts = await rowsByCompany();
    console.log(`Companies with rows in ${where}:`);
    if (counts.size === 0) console.log("  (none)");
    for (const [id, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${id.padEnd(36)} ${n} row(s)`);
    console.log("\nTo remove one: npm run offboard:company -- <org-id> " + args.join(" "));
  } else {
    if (orgId === "demo" && target === SHARED) {
      throw new Error("'demo' in the shared database is the seed's source data. Refusing to remove it.");
    }
    const sql = postgres(connectorUrl(target), { max: 1, onnotice: () => {} });
    try {
      // ---- One transaction, owned by the company being removed ----
      const removed = await sql.begin(async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
        const counts: Record<string, number> = {};
        for (const table of TABLES) {
          // No org_id in these statements, on purpose: the policy supplies it.
          const result = confirmed
            ? await tx.unsafe(`DELETE FROM sales.${table}`)
            : await tx.unsafe(`SELECT count(*)::int AS n FROM sales.${table}`);
          counts[table] = confirmed ? result.count : (result[0]?.n as number);
        }
        return counts;
      });

      // ---- Step 16: the append-only logs, as the owner (see APPEND_ONLY) ----
      const logs = await owner.begin(async (tx) => {
        const counts: Record<string, number> = {};
        for (const table of APPEND_ONLY) {
          const result = confirmed
            ? await tx.unsafe(`DELETE FROM sales.${table} WHERE org_id = $1`, [orgId])
            : await tx.unsafe(`SELECT count(*)::int AS n FROM sales.${table} WHERE org_id = $1`, [orgId]);
          counts[table] = confirmed ? result.count : (result[0]?.n as number);
        }
        return counts;
      });
      Object.assign(removed, logs);
      const ALL = [...TABLES, ...APPEND_ONLY];

      const total = Object.values(removed).reduce((a, b) => a + b, 0);
      const line = ALL.map((t) => `${t} ${removed[t]}`).join(", ");
      if (!confirmed) {
        console.log(`DRY RUN in ${where}, as stockroom_connector with app.tenant_id = ${orgId} (the two logs as the owner):`);
        console.log(`  would delete ${total} row(s): ${line}`);
        console.log("Nothing was changed. Add --yes to delete them.");
      } else {
        console.log(`Deleted in ${where}, as stockroom_connector with app.tenant_id = ${orgId} (the two logs as the owner):`);
        console.log(`  ${total} row(s): ${line}`);

        // ---- The proof, counted by the one role that could see leftovers ----
        const left = (await rowsByCompany()).get(orgId) ?? 0;
        if (left !== 0) throw new Error(`Checked as the owner: ${left} row(s) of ${orgId} are still there.`);
        const others = [...(await rowsByCompany())].map(([id, n]) => `${id} (${n})`).join(", ") || "none";
        console.log(`Checked as the owner: ${orgId} has 0 rows left. Companies still present: ${others}.`);
      }
    } finally {
      await sql.end();
    }
  }
} finally {
  await owner.end();
}
