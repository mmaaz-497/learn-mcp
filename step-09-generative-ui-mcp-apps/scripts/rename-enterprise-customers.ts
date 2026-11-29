/**
 * ONE-OFF, FOR THE SCREENSHOTS. Delete this file once it has been run.
 *
 *   npm run rename:demo -- <org-id> [--prod]
 *
 * Both companies were loaded from the same `demo` data, so both have the same
 * six customers. Isolation works, but a screenshot cannot SHOW it: the two
 * clients display identical names. This renames the enterprise company's
 * customers so the two companies are visibly different, and a request for the
 * other company's customer is visibly refused in both directions.
 *
 * It only ever runs UPDATEs on `sales.customers`, for the one company given,
 * as the CONNECTOR role inside forTenant, so row-level security confines every
 * statement to that company's rows. No row is deleted and no other table is
 * touched.
 */
import postgres from "postgres";
import { connectorUrl } from "./db-url.ts";
import { tenantDatabase } from "./tenant-databases.ts";

const orgId = process.argv[2];
if (!orgId || orgId.startsWith("--")) {
  console.error("Usage: npm run rename:demo -- <org-id> [--prod]");
  process.exit(1);
}

/** old name -> new name and city. The email follows the new city. */
const RENAMES = [
  ["Multan Mills", "Gujranwala Depot", "Gujranwala"],
  ["Lahore Traders", "Sialkot Supplies", "Sialkot"],
  ["Karachi Foods", "Peshawar Mart", "Peshawar"],
  ["Quetta Wholesale", "Rawalpindi Traders", "Rawalpindi"],
  ["Sukkur Supplies", "Hyderabad Foods", "Hyderabad"],
  ["Faisalabad Mart", "Bahawalpur Stores", "Bahawalpur"],
] as const;

const sql = postgres(connectorUrl(tenantDatabase("enterprise")), { max: 1, onnotice: () => {} });

try {
  const after = await sql.begin(async (tx) => {
    // The company for this transaction only, exactly as the server does it.
    await tx`SELECT set_config(${"app.tenant_id"}, ${orgId}, true)`;
    for (const [oldName, newName, city] of RENAMES) {
      await tx`UPDATE sales.customers
                  SET name = ${newName}, city = ${city}, email = ${`${city.toLowerCase()}@beacon.example`}
                WHERE name = ${oldName}`;
    }
    return tx`SELECT name, city FROM sales.customers ORDER BY customer_id`;
  });
  console.log(`Company ${orgId} now has:`);
  for (const row of after) console.log(`  ${row.name} (${row.city})`);
} finally {
  await sql.end();
}
