/**
 * Every business database this server routes to, for the scripts that run
 * from Node (migrations, the connector role, the seed).
 *
 * The Worker's own copy of this list is the allowlist in src/db.ts. Keep the
 * two in step: a database added here needs a Hyperdrive binding there.
 *
 * Both databases live in the same Neon branch (step-18 and step-18-staging, and dev for
 * local work), so their connection strings differ only in the database name.
 * That is why no extra connection string has to be pasted into .dev.vars: the
 * scripts derive each one from DATABASE_URL / DATABASE_URL_PROD. Moving the
 * enterprise company to its own Neon project later means giving it its own
 * URL here and its own Hyperdrive config, and nothing in src/ changes.
 */
export interface TenantDatabase {
  label: "shared" | "enterprise";
  /** The Hyperdrive binding in wrangler.jsonc that reaches this database. */
  binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
  /** The Postgres database name, or null for the branch's default (neondb). */
  database: string | null;
  /** Where create:role writes the connector URL: locally, and for production. */
  localVar: string;
  prodVar: string;
}

export const TENANT_DATABASES: TenantDatabase[] = [
  {
    label: "shared",
    binding: "HYPERDRIVE",
    database: null,
    localVar: "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
    prodVar: "CONNECTOR_URL_PROD",
  },
  {
    label: "enterprise",
    binding: "HYPERDRIVE_ENTERPRISE",
    database: "stockroom_enterprise",
    localVar: "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
    prodVar: "CONNECTOR_URL_ENTERPRISE_PROD",
  },
];

export const SHARED = TENANT_DATABASES[0] as TenantDatabase;

export function tenantDatabase(label: TenantDatabase["label"]): TenantDatabase {
  const found = TENANT_DATABASES.find((d) => d.label === label);
  if (!found) throw new Error(`No tenant database labelled ${label}.`);
  return found;
}

/** Points a connection string at another database on the same server. */
export function withDatabase(url: string, database: string | null): string {
  if (!database) return url;
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}
