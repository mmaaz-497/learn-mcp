import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { asCompany, connector, hasDb, owner } from "./helpers";

/**
 * PLANTED BUGS.
 *
 * A test suite that has never failed proves nothing. Each of the three classic
 * mistakes is introduced on purpose here, the data matrix's own check is run
 * against it, and the leak is confirmed to appear. Then the mistake is undone
 * and the same check is confirmed to pass.
 *
 * Every bug is planted with the OWNER connection and removed in an `afterEach`
 * that runs even when a test fails, so the database is always left correct.
 * Only sales.categories is used, and only rows named 'Planted%', so nothing
 * else is touched.
 */

const dbIt = hasDb ? it : it.skip;

const ORG_A = "planted-org-a";
const ORG_B = "planted-org-b";
const PLANTED = "Planted";
const SMUGGLED = "Smuggled by the planted bug";

beforeAll(async () => {
  if (!hasDb) return;
  for (const orgId of [ORG_A, ORG_B]) {
    await asCompany(orgId, async (tx) => {
      await tx`DELETE FROM sales.categories WHERE name LIKE ${`${PLANTED}%`}`;
      await tx`INSERT INTO sales.categories (org_id, name, default_margin_pct)
               VALUES (${orgId}, ${`${PLANTED} ${orgId}`}, 11)`;
    });
  }
});

/** Always put the schema back, whatever a test did to it. */
afterEach(async () => {
  if (!hasDb) return;
  const sql = owner();
  try {
    await sql`ALTER TABLE sales.categories ENABLE ROW LEVEL SECURITY`;
    await sql`ALTER TABLE sales.categories FORCE ROW LEVEL SECURITY`;
    await sql`DROP POLICY IF EXISTS tenant_isolation ON sales.categories`;
    await sql`CREATE POLICY tenant_isolation ON sales.categories
                USING (org_id = sales.current_tenant())
                WITH CHECK (org_id = sales.current_tenant())`;
  } finally {
    await sql.end();
  }
  await asCompany(ORG_B, (tx) => tx`DELETE FROM sales.categories WHERE name = ${SMUGGLED}`);
});

/** The matrix's own question: does anything here belong to the other company? */
const leaksFrom = (rows: readonly { org_id: string }[], otherOrg: string) => rows.some((row) => row.org_id === otherOrg);

// ---------------------------------------------------------------------------

describe("planted bug 1: a tool query with no company filter", () => {
  dbIt("leaks the other company's rows once the policy is gone", async () => {
    // A query that forgot `WHERE org_id = ...` is harmless on its own, because
    // the policy filters it anyway. To show what the policy is actually doing,
    // the policy is switched off at the same time. This is the state step 05
    // was in: correct only as long as every query remembers its filter.
    const sql = owner();
    try {
      await sql`ALTER TABLE sales.categories DISABLE ROW LEVEL SECURITY`;
    } finally {
      await sql.end();
    }

    const rows = (await asCompany(ORG_A, (tx) =>
      tx`SELECT org_id FROM sales.categories WHERE name LIKE ${`${PLANTED}%`}`,
    )) as unknown as { org_id: string }[];

    expect(leaksFrom(rows, ORG_B), "the matrix must see company B's row").toBe(true);
  });

  dbIt("is clean again with the policy in place", async () => {
    const rows = (await asCompany(ORG_A, (tx) =>
      tx`SELECT org_id FROM sales.categories WHERE name LIKE ${`${PLANTED}%`}`,
    )) as unknown as { org_id: string }[];

    expect(leaksFrom(rows, ORG_B)).toBe(false);
    expect(rows.every((row) => row.org_id === ORG_A)).toBe(true);
  });
});

describe("planted bug 2: a policy whose WITH CHECK lets anything through", () => {
  dbIt("lets company A write a row owned by company B", async () => {
    // Note what the real mistake is. LEAVING OUT `WITH CHECK` is not a hole:
    // Postgres then reuses the USING expression to check writes too. The hole
    // is a WITH CHECK that is permissive, which is what is planted here.
    const sql = owner();
    try {
      await sql`DROP POLICY tenant_isolation ON sales.categories`;
      await sql`CREATE POLICY tenant_isolation ON sales.categories
                  USING (org_id = sales.current_tenant())
                  WITH CHECK (true)`;
    } finally {
      await sql.end();
    }

    await asCompany(ORG_A, (tx) => tx`INSERT INTO sales.categories (org_id, name, default_margin_pct)
                                      VALUES (${ORG_B}, ${SMUGGLED}, 1)`);

    const planted = (await asCompany(
      ORG_B,
      (tx) => tx`SELECT name FROM sales.categories WHERE name = ${SMUGGLED}`,
    )) as readonly unknown[];

    expect(planted.length, "company B now holds a row company A wrote").toBe(1);
  });

  dbIt("is refused once WITH CHECK is correct again", async () => {
    await expect(
      asCompany(ORG_A, (tx) => tx`INSERT INTO sales.categories (org_id, name, default_margin_pct)
                                  VALUES (${ORG_B}, ${SMUGGLED}, 1)`),
    ).rejects.toThrow(/row-level security/i);
  });
});

describe("planted bug 3: a query that runs outside forTenant", () => {
  dbIt("sees nothing at all, because no company is set", async () => {
    // This is the failing-closed case, and it is why the mistake is survivable:
    // an empty answer rather than everyone's rows.
    const sql = connector();
    try {
      const rows = await sql`SELECT org_id FROM sales.categories WHERE name LIKE ${`${PLANTED}%`}`;
      expect(rows.length).toBe(0);
    } finally {
      await sql.end();
    }
  });

  dbIt("would have returned every company's rows without the policy", async () => {
    const ownerSql = owner();
    try {
      await ownerSql`ALTER TABLE sales.categories DISABLE ROW LEVEL SECURITY`;
    } finally {
      await ownerSql.end();
    }

    const sql = connector();
    try {
      const rows = (await sql`SELECT org_id FROM sales.categories WHERE name LIKE ${`${PLANTED}%`}`) as unknown as {
        org_id: string;
      }[];
      const companies = new Set(rows.map((row) => row.org_id));
      expect(companies.has(ORG_A)).toBe(true);
      expect(companies.has(ORG_B)).toBe(true);
    } finally {
      await sql.end();
    }
  });
});
