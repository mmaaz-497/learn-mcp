import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Sql, forTenant } from "./db";
import { type Tenant, tenantKey } from "./tenant";
import { asText, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { type ConfirmContext, confirmFirst, confirmationOutput, confirmationTokenField } from "./confirm";

/**
 * The company tools: settings, members, and seeing which companies you belong
 * to. Everything here is scoped to the company in the VERIFIED TOKEN. No tool
 * takes a company id, and no tool changes the company a token speaks for:
 * to work in another company, the user reconnects and picks it.
 *
 * Two stores, each for what it is good at:
 * - Neon holds the settings, in the company's own business database, under the
 *   same row-level security policy as its orders.
 * - Workers KV caches them, because they are read often and change rarely.
 *   Every key starts with the company (tenantKey), so one cache serves all
 *   companies without any of them seeing another's entry.
 * - D1 holds members and invitations, which belong to auth, not to business
 *   data.
 */

// ---------------------------------------------------------------------------
// Per-company settings
// ---------------------------------------------------------------------------

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  /** Step 15: a month's total sales at or above this sends sales.threshold_reached. */
  monthlySalesTarget: number;
  /** false means these are the server's defaults and no admin has set them. */
  setByCompany: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

/**
 * What a company gets before an admin has set anything.
 *
 * These are never applied silently (book lesson 19.11): every reply says
 * whether the values are the company's own or these defaults, so an admin can
 * see what is still unset rather than trusting numbers nobody chose.
 * Stockroom sells to Pakistani distributors, whose financial year starts in
 * July, which is why the default month is 7.
 */
export const DEFAULT_SETTINGS = {
  currency: "PKR",
  fiscalYearStartMonth: 7,
  salesThreshold: 100_000,
  // Step 15. Close to a typical month in the demo data (about 1,000,000), so
  // the event can be seen in testing; a real company sets its own.
  monthlySalesTarget: 1_000_000,
} as const;

/** Five minutes. Long enough to save most reads, short enough that a change elsewhere lands soon. */
const CACHE_TTL_SECONDS = 300;

function defaults(): CompanySettings {
  return { ...DEFAULT_SETTINGS, setByCompany: false, updatedAt: null, updatedBy: null };
}

/** Reads a company's settings: KV first, then its own database. */
export async function readSettings(sql: Sql, tenant: Tenant): Promise<{ settings: CompanySettings; cached: boolean }> {
  const key = tenantKey(tenant, "settings");
  const cached = await env.SETTINGS.get<CompanySettings>(key, "json");
  if (cached) return { settings: cached, cached: true };

  const [row] = await forTenant(sql, tenant.orgId, (tx) => tx`
    SELECT currency,
           fiscal_year_start_month::int AS month,
           sales_threshold::float8      AS threshold,
           monthly_target::float8       AS monthly_target,
           updated_at::text             AS updated_at,
           updated_by
    FROM sales.company_settings`);

  const settings: CompanySettings = row
    ? {
        currency: row.currency as string,
        fiscalYearStartMonth: row.month as number,
        salesThreshold: row.threshold as number,
        // An older row has no target yet: the default applies until an admin sets one.
        monthlySalesTarget: (row.monthly_target as number | null) ?? DEFAULT_SETTINGS.monthlySalesTarget,
        setByCompany: true,
        updatedAt: row.updated_at as string,
        updatedBy: row.updated_by as string,
      }
    : defaults();

  await env.SETTINGS.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

/**
 * Writes the settings, then DELETES the cache entry rather than overwriting it.
 * A delete cannot leave a stale value behind if the write to KV fails, and the
 * next read fills it from the database, which is the source of truth.
 */
export async function writeSettings(
  sql: Sql,
  tenant: Tenant,
  patch: Partial<Pick<CompanySettings, "currency" | "fiscalYearStartMonth" | "salesThreshold" | "monthlySalesTarget">>,
): Promise<CompanySettings> {
  const current = (await readSettings(sql, tenant)).settings;
  const next = {
    currency: patch.currency ?? current.currency,
    fiscalYearStartMonth: patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
    salesThreshold: patch.salesThreshold ?? current.salesThreshold,
    monthlySalesTarget: patch.monthlySalesTarget ?? current.monthlySalesTarget,
  };

  // org_id is written from the verified token, and WITH CHECK on the policy
  // refuses the row if it ever named another company.
  const [row] = await forTenant(sql, tenant.orgId, (tx) => tx`
    INSERT INTO sales.company_settings
      (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_target, updated_by)
    VALUES
      (${tenant.orgId}, ${next.currency}, ${next.fiscalYearStartMonth}, ${next.salesThreshold}, ${next.monthlySalesTarget}, ${tenant.userId})
    ON CONFLICT (org_id) DO UPDATE
      SET currency = EXCLUDED.currency,
          fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
          sales_threshold = EXCLUDED.sales_threshold,
          monthly_target = EXCLUDED.monthly_target,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
    RETURNING updated_at::text AS updated_at`);

  await env.SETTINGS.delete(tenantKey(tenant, "settings"));
  return {
    ...next,
    setByCompany: true,
    updatedAt: (row?.updated_at as string) ?? null,
    updatedBy: tenant.userId,
  };
}

// ---------------------------------------------------------------------------
// Companies and members (D1, the auth database)
// ---------------------------------------------------------------------------

export interface CompanyRow {
  name: string;
  role: string;
  current: boolean;
}

/** The companies this user belongs to, with the one this connection speaks for marked. */
export async function listMyCompanies(db: D1Database, tenant: Tenant): Promise<CompanyRow[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role
         FROM member m JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?
        ORDER BY m.createdAt`,
    )
    .bind(tenant.userId)
    .all<{ id: string; name: string; role: string }>();
  // The company ids stay out of the reply: the model has no use for one (no
  // tool takes a company id) and showing them invites it to try.
  return results.map((row) => ({ name: row.name, role: row.role, current: row.id === tenant.orgId }));
}

export class MemberError extends Error {}

/** How long an invitation can be accepted for. */
const INVITE_HOURS = 48;

/**
 * Invites someone to the caller's company, by writing Better Auth's own
 * `invitation` table.
 *
 * WHY NOT auth.api.inviteMember(). The organization plugin's endpoints are
 * written for a browser: they require headers and read the caller from a
 * SESSION COOKIE. An MCP request has a verified access token instead, so there
 * is no session for them to read. The tool therefore checks the caller's role
 * itself (the tenant context already re-read it from the database) and writes
 * the same row the plugin would. Accepting still goes through the plugin, at
 * /api/auth/organization/accept-invitation, from the invited person's browser.
 */
export async function inviteMember(
  db: D1Database,
  tenant: Tenant,
  email: string,
  role: "member" | "admin",
): Promise<{ email: string; role: string; expiresAt: string; acceptUrl: string }> {
  const existing = await db
    .prepare(
      `SELECT 1 FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ? AND lower(u.email) = ?`,
    )
    .bind(tenant.orgId, email)
    .first();
  if (existing) throw new MemberError(`${email} is already a member of your company.`);

  // Replace any pending invitation for the same person, so one email cannot
  // collect several live invitations and so the expiry restarts.
  await db
    .prepare(`DELETE FROM invitation WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'`)
    .bind(tenant.orgId, email)
    .run();

  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITE_HOURS * 60 * 60 * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    // Better Auth stores dates as ISO strings in SQLite, so these match what
    // its own accept-invitation endpoint expects to read back.
    .bind(id, tenant.orgId, email, role, expiresAt, new Date().toISOString(), tenant.userId)
    .run();

  return { email, role, expiresAt, acceptUrl: `${env.BETTER_AUTH_URL}/accept-invitation?id=${id}` };
}

/**
 * Removes a member of the caller's company, by email: the only identifier the
 * read tools expose (list_company_members returns names, emails and roles, and
 * no tool accepts a user id).
 */
/**
 * Step 16: every check that can refuse a removal, WITHOUT removing anyone, so
 * the tool can refuse early and only ask the user to confirm a removal that
 * would really happen.
 */
export async function findRemovable(
  db: D1Database,
  tenant: Tenant,
  email: string,
): Promise<{ memberId: string; userId: string; role: string; name: string }> {
  const target = await db
    .prepare(
      `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.name AS name
         FROM member m JOIN user u ON u.id = m.userId
        WHERE m.organizationId = ? AND lower(u.email) = ?`,
    )
    .bind(tenant.orgId, email)
    .first<{ memberId: string; userId: string; role: string; name: string }>();
  // The same message whether the person is in another company or nowhere at
  // all, so the reply cannot answer "does this person exist elsewhere?".
  if (!target) throw new MemberError(`No member of your company has the email ${email}.`);

  if (target.userId === tenant.userId) {
    throw new MemberError("You cannot remove yourself. Ask another admin in your company to do it.");
  }

  // A company with no admin can never invite or change anything again, so the
  // last one cannot be removed.
  if (target.role.includes("admin") || target.role.includes("owner")) {
    const row = await db
      .prepare(`SELECT count(*) AS n FROM member WHERE organizationId = ? AND (role LIKE '%admin%' OR role LIKE '%owner%')`)
      .bind(tenant.orgId)
      .first<{ n: number }>();
    if ((row?.n ?? 0) <= 1) {
      throw new MemberError("That is your company's only admin. Make someone else an admin first.");
    }
  }
  return target;
}

export async function removeMember(db: D1Database, tenant: Tenant, email: string): Promise<{ name: string }> {
  const target = await findRemovable(db, tenant, email);
  // The id was found inside this company (organizationId = the verified
  // company), so the DELETE can only ever reach this company's member row.
  await db.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`).bind(target.memberId, tenant.orgId).run();
  // Their token keeps its signature, but the membership check at the start of
  // the next request finds nothing and refuses it (see src/tenant.ts).
  return { name: target.name };
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const ADMIN_ONLY = (tool: string, role: string) =>
  `Forbidden (403): only company admins can use ${tool}. Your role is ${role}. Ask a company admin to do it.`;

const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.string().email("Use a complete email address."))
  .describe("The person's email address, as list_company_members shows it.");

export function registerCompanyTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies you belong to and your role in each, and show which one this connection is working in. " +
        "This connection only ever sees that one company: to work in another, reconnect the Stockroom server and " +
        "choose it while signing in. No tool can switch company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const companies = await listMyCompanies(env.DB, tenant);
      const note = "This connection works in the company marked current. Reconnect to choose another one.";
      const current = companies.find((c) => c.current);
      return {
        content: [
          {
            type: "text",
            text: `You belong to ${companies.length} company(ies), working in ${current?.name ?? "unknown"} as ${
              tenant.role
            }.\n${asText(companies)}\n${note}`,
          },
        ],
        structuredContent: { companies, note },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Your company's settings: the currency amounts are in, the month its financial year starts, and the order " +
        "total that counts as a large sale, and the monthly sales target that sends the sales.threshold_reached event. Use these when reporting money or deciding what is a big order, instead " +
        "of assuming. setByCompany is false when no admin has set them and the server's defaults are being shown.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartMonth: z.number(),
        salesThreshold: z.number(),
        monthlySalesTarget: z.number(),
        setByCompany: z.boolean(),
        updatedAt: z.string().nullable(),
        updatedBy: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { settings } = await readSettings(sql, tenant);
      const how = settings.setByCompany
        ? "set by your company"
        : "the server's defaults, because no admin has set them yet";
      return {
        content: [{ type: "text", text: `Settings (${how}):\n${asText(settings)}` }],
        structuredContent: settings,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change your company's settings. Only company admins can use this. Give only the values you want to change; " +
        "the rest stay as they are.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .trim()
            .toUpperCase()
            .regex(/^[A-Z]{3}$/, "A three-letter ISO currency code, such as PKR or USD.")
            .optional(),
          fiscalYearStartMonth: z.number().int().min(1).max(12).optional().describe("1 for January, 7 for July."),
          salesThreshold: z
            .number()
            .min(0)
            .max(1_000_000_000)
            .optional()
            .describe("An order at or above this total counts as a large sale, in the currency above."),
          monthlySalesTarget: z
            .number()
            .min(0)
            .max(1_000_000_000_000)
            .optional()
            .describe("A month's total sales at or above this sends the sales.threshold_reached event, in the currency above."),
        })
        .refine((v) => Object.values(v).some((value) => value !== undefined), {
          message: "Give at least one setting to change.",
        }),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartMonth: z.number(),
        salesThreshold: z.number(),
        monthlySalesTarget: z.number(),
        setByCompany: z.boolean(),
        updatedAt: z.string().nullable(),
        updatedBy: z.string().nullable(),
      }),
      // It changes existing values, so it is not read-only and not idempotent
      // in the sense a host cares about: the host should ask before running it.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (patch) => {
      // Step 11: the rate limit comes first, so refused calls count too.
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return toolError(ADMIN_ONLY("update_company_settings", tenant.role));
      const settings = await writeSettings(sql, tenant, patch);
      return {
        content: [{ type: "text", text: `Settings updated for your company.\n${asText(settings)}` }],
        structuredContent: settings,
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to your company by email, as a member or an admin. Only company admins can use this. " +
        "The server does not send email: it returns a link the person opens to accept, and the invitation expires " +
        `in ${INVITE_HOURS} hours.`,
      inputSchema: z.object({
        email,
        role: z
          .enum(["member", "admin"])
          .default("member")
          .describe("member can read the company's data; admin can also change settings and manage members."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.string(),
        expiresAt: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      // Step 11: the rate limit comes first, so refused calls count too.
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return toolError(ADMIN_ONLY("invite_member", tenant.role));
      try {
        const invitation = await inviteMember(env.DB, tenant, email, role);
        return {
          content: [
            {
              type: "text",
              text: `Invited ${invitation.email} as ${invitation.role}. They accept by opening:\n${invitation.acceptUrl}\nThe link expires at ${invitation.expiresAt}.`,
            },
          ],
          structuredContent: invitation,
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove someone from your company, by the email shown in list_company_members. Only company admins can use " +
        "this. They lose access to your company's data on their very next request, even if they are signed in. " +
        "Their Stockroom account itself is not deleted, and neither is any data they entered. " +
        "The admin must confirm first: the server asks them to type the email, or (in a client without forms) " +
        "returns a confirmationToken to send back after their explicit yes.",
      inputSchema: z.object({ email, confirmationToken: confirmationTokenField }),
      outputSchema: z.object({ removed: z.string().optional(), name: z.string().optional(), ...confirmationOutput }),
      // Removing access is destructive: the host should confirm it.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { email } = args;
      // Step 11: the rate limit comes first, so refused calls count too.
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return toolError(ADMIN_ONLY("remove_member", tenant.role));
      try {
        // Step 16: refuse what cannot happen BEFORE asking, then ask the admin
        // to type the email of the person being removed.
        const target = await findRemovable(env.DB, tenant, email);
        const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
          tool: "remove_member",
          args,
          summary: `This removes ${target.name} (${email}) from your company; they lose access on their next request.`,
          typeToConfirm: email,
        });
        if (gate) return gate as never;
        const { name } = await removeMember(env.DB, tenant, email);
        return {
          content: [{ type: "text", text: `Removed ${name} (${email}) from your company. Access ends on their next request.` }],
          structuredContent: { removed: email, name },
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        throw error;
      }
    },
  );
}
