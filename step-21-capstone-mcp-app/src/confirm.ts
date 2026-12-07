import { CLIENT_CAPABILITIES_META_KEY, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Tenant } from "./tenant";
import { toolError } from "./tool-result";

/*
 * Step 16: CONFIRMATIONS FOR DESTRUCTIVE TOOLS.
 *
 * A destructive tool (remove_member, clear_draft, replacing a policy document)
 * must not run just because the model decided to call it. The user has to say
 * yes, and type the thing being destroyed, before anything changes.
 *
 * Two ways to ask, picked per request from what the client declared:
 *
 * 1. ELICITATION (a client that declares `elicitation` in its capabilities).
 *    The tool returns `input_required` with a form-mode elicitation. The host
 *    shows the form to the user, and retries the SAME tools/call with the
 *    user's answer (`inputResponses`) and our `requestState`.
 *
 * 2. THE TWO-CALL FALLBACK (every other client). The first call changes
 *    nothing and returns a summary plus a `confirmationToken`. The model shows
 *    the summary to the user, and only after their yes calls again with the
 *    same arguments and that token.
 *
 * WHY THE STATE IS SEALED. This server is stateless: it remembers nothing
 * between the two calls, so it hands the context to the client and gets it
 * back. Anything that comes back from a client is attacker-controlled input,
 * so the state is signed with HMAC-SHA256 under CONFIRM_SECRET (a Wrangler
 * secret) and binds:
 *   company + user  -> a state minted for one person is refused for anyone else
 *   tool + args     -> "remove ali@x" cannot be turned into "remove sara@x"
 *   expiry          -> an old confirmation cannot be used tomorrow
 * A state that is missing, changed, expired or from another user is refused,
 * and nothing runs.
 *
 * WHAT IS NEVER ASKED. A form asks only for the word or email being confirmed,
 * never for a password, token or payment detail (those would use URL mode, in
 * step 20).
 */

/** How long a confirmation stays valid. Long enough to read and type, short enough not to linger. */
export const CONFIRM_TTL_SECONDS = 300;

/** What the sealed state carries. Nothing secret: it is signed, not encrypted. */
export interface ConfirmClaims {
  v: 1;
  orgId: string;
  userId: string;
  tool: string;
  /** SHA-256 of the tool's arguments, so the retry must send the same ones. */
  args: string;
  /** Unix seconds. */
  exp: number;
}

/** Why a sealed state was refused. Each one is a separate test. */
export type Refusal = "malformed" | "bad_signature" | "expired" | "other_user" | "other_tool" | "changed_arguments";

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  // A short secret would make the signature guessable. Fail closed: no key, no confirmations.
  if (secret.length < 32) throw new Error("CONFIRM_SECRET must be at least 32 characters.");
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * A stable hash of a tool's arguments. Keys are sorted so { a, b } and { b, a }
 * hash the same, and the confirmation token itself is left out (it cannot
 * cover itself).
 */
export async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const { confirmationToken: _ignored, ...rest } = args;
  const canonical = JSON.stringify(rest, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical));
  return toBase64Url(new Uint8Array(digest));
}

/** Signs the claims: base64url(JSON) + "." + base64url(HMAC). */
export async function seal(claims: ConfirmClaims, secret: string): Promise<string> {
  const body = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Checks a sealed state against what THIS call is: the verified caller, the
 * tool and its arguments, and the time. Returns the reason for a refusal, or
 * null when it may proceed.
 */
export async function check(
  sealed: unknown,
  expected: Omit<ConfirmClaims, "v" | "exp">,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<Refusal | null> {
  if (typeof sealed !== "string" || sealed.length > 2000) return "malformed";
  const [body, signature, extra] = sealed.split(".");
  if (!body || !signature || extra !== undefined) return "malformed";
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes) return "malformed";

  // crypto.subtle.verify compares in constant time, so the signature cannot be
  // found one byte at a time by timing the replies.
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), signatureBytes, encoder.encode(body));
  if (!valid) return "bad_signature";

  const bodyBytes = fromBase64Url(body);
  if (!bodyBytes) return "malformed";
  let claims: ConfirmClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(bodyBytes)) as ConfirmClaims;
  } catch {
    return "malformed";
  }
  if (claims.v !== 1) return "malformed";
  if (typeof claims.exp !== "number" || claims.exp < nowSeconds) return "expired";
  if (claims.orgId !== expected.orgId || claims.userId !== expected.userId) return "other_user";
  if (claims.tool !== expected.tool) return "other_tool";
  if (claims.args !== expected.args) return "changed_arguments";
  return null;
}

const REFUSED: Record<Refusal, string> = {
  malformed: "That confirmation is not one this server issued.",
  bad_signature: "That confirmation has been altered.",
  expired: "That confirmation has expired.",
  other_user: "That confirmation was issued to someone else.",
  other_tool: "That confirmation was issued for a different action.",
  changed_arguments: "That confirmation was issued for different details.",
};

// ---------------------------------------------------------------------------
// The gate the destructive tools call
// ---------------------------------------------------------------------------

/** The parts of the SDK's request context this file reads. */
export type ConfirmContext = {
  mcpReq: {
    _meta?: unknown;
    envelope?: unknown;
    inputResponses?: Record<string, unknown>;
    requestState: () => unknown;
  };
};

/**
 * Did the client declare form-mode elicitation on THIS request? (2026-07-28:
 * capabilities ride on every request.) `elicitation: {}` means form mode.
 */
export function declaresElicitation(ctx: ConfirmContext): boolean {
  type Caps = { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const fromEnvelope = (ctx.mcpReq.envelope as Record<string, Caps> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const fromMeta = (ctx.mcpReq._meta as Record<string, Caps> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const elicitation = (fromEnvelope ?? fromMeta)?.elicitation;
  if (typeof elicitation !== "object" || elicitation === null) return false;
  return "form" in elicitation || !("url" in elicitation);
}

/** The key of our one question, in inputRequests and inputResponses. */
const CONFIRM_KEY = "confirm";

const confirmForm = z.object({
  typed: z.string().max(254).describe("Type it exactly as shown to confirm."),
});

/** The fallback's `confirmationToken` argument, for each destructive tool's inputSchema. */
export const confirmationTokenField = z
  .string()
  .max(2000)
  .optional()
  .describe(
    "Only for the second call of a confirmation: the confirmationToken from the first call. " +
      "Send it ONLY after showing the user what will happen and getting their explicit yes. Never invent one.",
  );

/** The fields a destructive tool's outputSchema adds, so the "please confirm" reply is still a valid result. */
export const confirmationOutput = {
  needsConfirmation: z.boolean().optional(),
  confirmationToken: z.string().optional(),
  expiresAt: z.string().optional(),
};

export interface ConfirmRequest {
  tool: string;
  /** The tool's arguments as received, so the retry can be bound to them. */
  args: Record<string, unknown>;
  /** One plain sentence: exactly what will happen. */
  summary: string;
  /** What the user must type: the email, the document name, or a word such as CLEAR. */
  typeToConfirm: string;
  /**
   * Step 20: "cost" asks before spending a large share of the plan. It can be
   * undone in the sense that nothing is destroyed, so the warning differs.
   */
  kind?: "destructive" | "cost";
}

/**
 * Step 20: did the client declare URL-mode elicitation on THIS request? Then
 * it can open a link (Stripe Checkout) for the user and tell us they went.
 */
export function declaresUrlElicitation(ctx: ConfirmContext): boolean {
  type Caps = { elicitation?: { url?: unknown } } | undefined;
  const fromEnvelope = (ctx.mcpReq.envelope as Record<string, Caps> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const fromMeta = (ctx.mcpReq._meta as Record<string, Caps> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const elicitation = (fromEnvelope ?? fromMeta)?.elicitation;
  return typeof elicitation === "object" && elicitation !== null && "url" in elicitation;
}

/** Step 20: the sealed-state check, for a tool that builds its own input_required (upgrade_plan). */
export async function checkState(ctx: ConfirmContext, tenant: Tenant, tool: string, args: Record<string, unknown>): Promise<string | null> {
  const refusal = await check(ctx.mcpReq.requestState(), { orgId: tenant.orgId, userId: tenant.userId, tool, args: await hashArgs(args) }, secret());
  return refusal ? REFUSED[refusal] : null;
}

/** Step 20: a sealed state for this caller, tool and arguments. */
export async function mintState(tenant: Tenant, tool: string, args: Record<string, unknown>): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + CONFIRM_TTL_SECONDS;
  return seal({ v: 1, orgId: tenant.orgId, userId: tenant.userId, tool, args: await hashArgs(args), exp }, secret());
}

/** What the gate returns when the tool must stop: a tool result to send back as is. */
type GateResult = Record<string, unknown> & { content?: unknown };

function secret(): string {
  return env.CONFIRM_SECRET ?? "";
}

/**
 * Call this right before the destructive part of a tool, after every cheap
 * check (role, "does it exist?") has passed. Returns null when the user has
 * confirmed and the tool may go on, or a result to return instead.
 */
export async function confirmFirst(ctx: ConfirmContext, tenant: Tenant, request: ConfirmRequest): Promise<GateResult | null> {
  const args = await hashArgs(request.args);
  const expected = { orgId: tenant.orgId, userId: tenant.userId, tool: request.tool, args };
  const exp = Math.floor(Date.now() / 1000) + CONFIRM_TTL_SECONDS;
  const mint = () => seal({ v: 1, ...expected, exp }, secret());

  if (declaresElicitation(ctx)) {
    const state = ctx.mcpReq.requestState();
    if (state === undefined) {
      // Round one: ask. Nothing has changed yet.
      return inputRequired({
        inputRequests: {
          [CONFIRM_KEY]: inputRequired.elicit({
            message: `${request.summary}${warning(request)} To confirm, type: ${request.typeToConfirm}`,
            requestedSchema: confirmForm,
          }),
        },
        requestState: await mint(),
      }) as unknown as GateResult;
    }
    // Round two: the state must be ours, for this caller, tool and arguments.
    const refusal = await check(state, expected, secret());
    if (refusal) return refuse(tenant, request.tool, refusal);

    const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    if (answer.kind !== "elicit" || answer.action !== "accept") {
      return toolError(`Cancelled by the user. Nothing was changed.`);
    }
    const parsed = confirmForm.safeParse(answer.content);
    if (!parsed.success || !sameText(parsed.data.typed, request.typeToConfirm)) {
      return toolError(`What was typed did not match "${request.typeToConfirm}", so nothing was changed.`);
    }
    return null;
  }

  // The two-call fallback.
  const token = request.args.confirmationToken;
  if (token === undefined) {
    const confirmationToken = await mint();
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Nothing has been changed yet. ${request.summary}${warning(request)} ` +
            `Show this to the user and ask them to confirm by typing "${request.typeToConfirm}". ` +
            "Only if they do, call this tool again with exactly the same arguments plus this confirmationToken: " +
            `${confirmationToken} (valid for ${CONFIRM_TTL_SECONDS / 60} minutes).`,
        },
      ],
      structuredContent: {
        needsConfirmation: true,
        confirmationToken,
        expiresAt: new Date(exp * 1000).toISOString(),
      },
    };
  }
  const refusal = await check(token, expected, secret());
  return refusal ? refuse(tenant, request.tool, refusal) : null;
}

function warning(request: ConfirmRequest): string {
  return request.kind === "cost" ? "" : " This cannot be undone.";
}

function sameText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function refuse(tenant: Tenant, tool: string, refusal: Refusal) {
  // The reason goes to the log for the audit trail; the token itself never does.
  console.warn(JSON.stringify({ event: "confirmation.refused", orgId: tenant.orgId, requestId: tenant.requestId, tool, refusal }));
  return toolError(`${REFUSED[refusal]} Nothing was changed. Call the tool again without a confirmationToken to get a new one.`);
}
