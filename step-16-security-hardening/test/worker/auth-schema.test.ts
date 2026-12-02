import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import { auth } from "../../src/auth";

describe("auth database schema", () => {
  it("the committed migrations create every table and column Better Auth needs", async () => {
    // getMigrations compares Better Auth's config (with all plugins) against
    // the test D1 database, which test/setup.ts built from ./migrations.
    const { toBeCreated, toBeAdded, compileMigrations } = await getMigrations(auth.options);
    if (toBeCreated.length > 0 || toBeAdded.length > 0) {
      // Print the missing SQL, so it can be saved as the next migration file.
      console.log(`Missing schema. Save this as a new file in ./migrations:\n\n${await compileMigrations()}`);
    }
    expect(toBeCreated.map((t) => t.table)).toEqual([]);
    expect(toBeAdded.map((t) => t.table)).toEqual([]);
  });
});
