/**
 * Step 17: signing in to the deployed server as the eval user, and calling it
 * over MCP. Shared by `npm run evals` (the model picks the tools) and
 * `npm run smoke` (this script calls them directly, free).
 *
 * The token comes from the server's own OAuth flow, exactly as Claude and
 * ChatGPT get one: register a client, authorize with PKCE, sign in, consent,
 * exchange the code. The eval user's credentials live in .dev.vars and are
 * never printed.
 */
import { createHash, randomBytes } from "node:crypto";
import { fromDevVars, setDevVar } from "./db-url.ts";

export const BASE = (fromDevVars("EVAL_SERVER_URL") ?? "https://learn-mcp-step-17.maaz-mcp.workers.dev").replace(/\/$/, "");
export const MCP_URL = `${BASE}/mcp`;
// A loopback redirect, allowed for native clients. Never opened: the script
// reads the code from the redirect itself.
const REDIRECT_URI = "http://127.0.0.1:8976/callback";
const PROTOCOL_VERSION = "2026-07-28";

// ---------------------------------------------------------------------------
// 1. A token for the eval user, through the server's own OAuth flow
// ---------------------------------------------------------------------------

/** Keeps the session cookie Better Auth sets, as a browser would. */
class Cookies {
  private jar = new Map<string, string>();
  take(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const at = pair?.indexOf("=") ?? -1;
      if (pair && at > 0) this.jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }
  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

/** The signed part of an authorize request, as the /login and /consent pages send it back (see src/pages.ts). */
function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.toString();
}

async function postJson(path: string, body: unknown, cookies: Cookies): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    // Better Auth checks Origin on cookie-carrying POSTs, as it would for our own pages.
    headers: { "Content-Type": "application/json", Origin: BASE, Cookie: cookies.header() },
    body: JSON.stringify(body),
  });
  cookies.take(response);
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, data };
}

function evalUser(): { email: string; password: string } {
  let email = fromDevVars("EVAL_USER_EMAIL");
  let password = fromDevVars("EVAL_USER_PASSWORD");
  if (!email || !password) {
    email = `evals-${randomBytes(4).toString("hex")}@stockroom.test`;
    password = randomBytes(24).toString("base64url");
    setDevVar("EVAL_USER_EMAIL", email);
    setDevVar("EVAL_USER_PASSWORD", password);
    console.log(`Created eval user credentials in .dev.vars (${email}).`);
  }
  return { email, password };
}

export async function getEvalToken(): Promise<{ token: string; orgId: string }> {
  const cookies = new Cookies();

  // a. Register this script as an OAuth client, as Claude and ChatGPT do.
  const registered = await postJson(
    "/api/auth/oauth2/register",
    {
      client_name: "Stockroom evals",
      // A command-line program is a "native" client (RFC 8252): only those may
      // use a plain-http loopback redirect. A "web" client must use https.
      application_type: "native",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    cookies,
  );
  const clientId = registered.data.client_id;
  if (typeof clientId !== "string") throw new Error(`Client registration failed (${registered.status}).`);

  // b. Start the authorize request with PKCE; the server answers with its sign-in page.
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${BASE}/api/auth/oauth2/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email",
    state: randomBytes(8).toString("hex"),
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  })) authorize.searchParams.set(k, v);
  const start = await fetch(authorize, { redirect: "manual" });
  // A browser gets a 302; a client that does not ask for HTML gets the same
  // next step as JSON, { redirect: true, url }. Accept either.
  const startBody = (await start.json().catch(() => ({}))) as { url?: string };
  const loginUrl = start.headers.get("location") ?? startBody.url ?? null;
  if (!loginUrl) throw new Error(`The authorize request did not redirect to sign-in (${start.status}).`);

  // c. Sign in (or, on the first run, sign up) with the signed request attached.
  const { email, password } = evalUser();
  const oauthQuery = signedQuery(loginUrl);
  let signIn = await postJson("/api/auth/sign-in/email", { email, password, oauth_query: oauthQuery }, cookies);
  if (signIn.status >= 400) {
    signIn = await postJson("/api/auth/sign-up/email", { email, password, name: "Stockroom Evals", oauth_query: oauthQuery }, cookies);
  }
  let next = signIn.data.url;
  if (typeof next !== "string") throw new Error(`Sign-in failed (${signIn.status}): ${String(signIn.data.message ?? "")}`);

  // d. Accept the consent screen, as the user would by clicking Allow.
  if (next.includes("/consent")) {
    const consent = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(next) }, cookies);
    next = consent.data.url;
    if (typeof next !== "string") throw new Error(`Consent failed (${consent.status}).`);
  }
  const code = new URL(next).searchParams.get("code");
  if (!code) throw new Error(`No authorization code came back (ended at ${new URL(next).pathname}).`);

  // e. Exchange the code for an access token bound to this server's /mcp.
  const tokenResponse = await fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: MCP_URL }),
  });
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) throw new Error(`Token exchange failed (${tokenResponse.status}).`);

  // The company comes from the verified token on the server; here it is only read, to print the seed command.
  const payload = JSON.parse(Buffer.from(tokens.access_token.split(".")[1] ?? "", "base64url").toString()) as { org_id?: string };
  return { token: tokens.access_token, orgId: payload.org_id ?? "(unknown)" };
}

// ---------------------------------------------------------------------------
// 2. Which widget each tool shows, read from the live server's tools/list
// ---------------------------------------------------------------------------

/**
 * One MCP request to the deployed server, the way a 2026-07-28 client sends it:
 * the protocol headers plus the version and capabilities in params._meta
 * (there is no initialize handshake any more).
 */
export async function mcpRequest(token: string, method: string, params: Record<string, unknown> = {}, name?: string): Promise<{ result?: Record<string, unknown>; error?: { message?: string } }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await response.text();
  // The answer is JSON or one server-sent event; take the JSON either way.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}");
  if (!response.ok) throw new Error(`${method} failed (${response.status}): ${text.slice(0, 200)}`);
  return JSON.parse(json);
}

/** Which ui:// widget each tool shows, read from the live server's tools/list. */
export async function widgetsByTool(token: string): Promise<Map<string, string | null>> {
  const { result } = await mcpRequest(token, "tools/list");
  const tools = (result as { tools?: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] } | undefined)?.tools;
  if (!tools) throw new Error("tools/list returned no tools.");
  return new Map(tools.map((t) => [t.name, t._meta?.ui?.resourceUri ?? null]));
}

