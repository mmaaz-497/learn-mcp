/**
 * The business database, for the scripts that run from Node (migrations, the
 * connector role, the seed).
 *
 * Stockroom Inventory has ONE business database per environment (dev, staging,
 * production): every company's rows share its tables under row-level security.
 * Step 07's enterprise database is left out (see NOTES.md, "Extras left out").
 */
export interface TenantDatabase {
  label: "shared";
  binding: "HYPERDRIVE";
  /** The Postgres database name, or null for the branch's default (neondb). */
  database: string | null;
  /** Where create:role writes the connector URL: locally, and for staging / production. */
  localVar: string;
  prodVar: string;
}

export const SHARED: TenantDatabase = {
  label: "shared",
  binding: "HYPERDRIVE",
  database: null,
  localVar: "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  prodVar: "CONNECTOR_URL_PROD",
};

export const TENANT_DATABASES: TenantDatabase[] = [SHARED];

/** Points a connection string at another database on the same server. */
export function withDatabase(url: string, database: string | null): string {
  if (!database) return url;
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}
