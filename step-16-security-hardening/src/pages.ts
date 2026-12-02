/**
 * The pages Better Auth needs during the OAuth sign-in: /login, /consent and,
 * for someone in more than one company, /choose-company.
 *
 * Better Auth does not ship UI. When Claude or ChatGPT starts a sign-in, Better
 * Auth redirects the browser here with a SIGNED copy of the authorize request
 * in the query string (`sig`, `ba_param`, ...). Each page sends that signed
 * query back as `oauth_query`, so Better Auth can continue the same request
 * and cannot be tricked into continuing a different one.
 *
 * The pages are static: they contain no user data from the server. Values read
 * from the URL are shown with textContent, never as HTML, and a strict
 * Content-Security-Policy allows only this page's own inline script and style.
 */

const STYLE = `
  :root { color-scheme: light dark; --fg: #1f2328; --bg: #f6f8fa; --card: #fff; --muted: #59636e; --accent: #0b6bcb; --border: #d1d9e0; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --card: #161b22; --muted: #9198a1; --accent: #4493f8; --border: #3d444d; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
  main { width: 100%; max-width: 380px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p { color: var(--muted); margin: 0 0 16px; }
  label { display: block; font-size: 14px; margin: 12px 0 4px; }
  input { width: 100%; padding: 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; background: transparent; color: inherit; }
  button { width: 100%; margin-top: 16px; padding: 10px; border: 0; border-radius: 8px; font: inherit; font-weight: 600; color: #fff; background: var(--accent); cursor: pointer; }
  button.secondary { background: transparent; color: var(--fg); border: 1px solid var(--border); }
  .link { background: none; color: var(--accent); width: auto; padding: 0; margin: 16px 0 0; font-weight: 400; }
  .error { color: #d1242f; min-height: 1.5em; margin-top: 12px; font-size: 14px; }
  code { word-break: break-all; }
`;

// Rebuilds the signed OAuth query from this page's URL: the signature, the
// list of signed parameter names (ba_param), and those parameters only. This
// mirrors buildSignedOAuthQuery in @better-auth/oauth-provider's client plugin.
const SIGNED_QUERY_SCRIPT = `
  function signedOAuthQuery() {
    const params = new URLSearchParams(location.search);
    if (!params.has("sig")) return null;
    const names = new Set(params.getAll("ba_param"));
    if (names.size === 0) return null;
    const signed = new URLSearchParams();
    for (const [key, value] of params) {
      if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
    }
    return signed.toString();
  }
  async function postJson(path, body) {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong.");
    return data;
  }
`;

const LOGIN_SCRIPT = `
  ${SIGNED_QUERY_SCRIPT}
  let mode = "sign-in";
  const form = document.getElementById("form");
  const nameRow = document.getElementById("name-row");
  const title = document.getElementById("title");
  const submit = document.getElementById("submit");
  const toggle = document.getElementById("toggle");
  const error = document.getElementById("error");

  toggle.addEventListener("click", () => {
    mode = mode === "sign-in" ? "sign-up" : "sign-in";
    const signUp = mode === "sign-up";
    nameRow.hidden = !signUp;
    title.textContent = signUp ? "Create your account" : "Sign in";
    submit.textContent = signUp ? "Create account" : "Sign in";
    toggle.textContent = signUp ? "I already have an account" : "Create an account";
    error.textContent = "";
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.textContent = "";
    const oauthQuery = signedOAuthQuery();
    if (!oauthQuery) { error.textContent = "Start sign-in from Claude or ChatGPT by adding the connector."; return; }
    const data = new FormData(form);
    const body = { email: data.get("email"), password: data.get("password"), oauth_query: oauthQuery };
    if (mode === "sign-up") body.name = data.get("name");
    submit.disabled = true;
    try {
      const result = await postJson(mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", body);
      // Better Auth continues the OAuth request and answers with the next URL
      // (the consent page, or straight back to the client).
      if (result.url) location.href = result.url;
      else error.textContent = "Signed in, but the sign-in request could not continue. Try connecting again.";
    } catch (e) {
      error.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
`;

const CONSENT_SCRIPT = `
  ${SIGNED_QUERY_SCRIPT}
  const params = new URLSearchParams(location.search);
  // client_id and scope come from the URL, so they are shown as plain text only.
  document.getElementById("client").textContent = params.get("client_id") || "an unknown app";
  document.getElementById("scopes").textContent = params.get("scope") || "(none)";
  const error = document.getElementById("error");

  async function answer(accept) {
    error.textContent = "";
    const oauthQuery = signedOAuthQuery();
    if (!oauthQuery) { error.textContent = "This consent link is missing its signature. Connect again from Claude or ChatGPT."; return; }
    try {
      const result = await postJson("/api/auth/oauth2/consent", { accept, oauth_query: oauthQuery });
      if (result.url) location.href = result.url;
    } catch (e) {
      error.textContent = e.message;
    }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));
`;

// The company picker, shown only to someone in more than one company.
// 1. List the user's companies (Better Auth reads them from the session cookie).
// 2. On a click, set that company as the session's active company.
// 3. Continue the signed OAuth request; the server checks the choice is a real
//    membership before it lets the sign-in go on (see postLogin in auth.ts).
const CHOOSE_SCRIPT = `
  ${SIGNED_QUERY_SCRIPT}
  const list = document.getElementById("companies");
  const error = document.getElementById("error");

  async function choose(organizationId) {
    error.textContent = "";
    const oauthQuery = signedOAuthQuery();
    if (!oauthQuery) { error.textContent = "This link is missing its signature. Connect again from Claude or ChatGPT."; return; }
    for (const b of list.querySelectorAll("button")) b.disabled = true;
    try {
      await postJson("/api/auth/organization/set-active", { organizationId });
      const result = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery });
      if (result.url) location.href = result.url;
      else error.textContent = "The sign-in could not continue. Connect again from Claude or ChatGPT.";
    } catch (e) {
      error.textContent = e.message;
      for (const b of list.querySelectorAll("button")) b.disabled = false;
    }
  }

  (async () => {
    try {
      const response = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
      const companies = response.ok ? await response.json() : [];
      if (!Array.isArray(companies) || companies.length === 0) {
        error.textContent = "No companies found for this account. Connect again from Claude or ChatGPT.";
        return;
      }
      for (const company of companies) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        // Company names are user data, so they are set as text, never as HTML.
        button.textContent = company.name;
        button.addEventListener("click", () => choose(company.id));
        list.appendChild(button);
      }
    } catch (e) {
      error.textContent = "Could not load your companies. Try connecting again.";
    }
  })();
`;

// Accepting an invitation (step 07). invite_member returns a link to this page
// with ?id=<invitation id>. The invited person signs in or signs up here, then
// the page calls Better Auth's own accept-invitation endpoint, which adds them
// to the company with the role in the invitation. This page is NOT part of the
// OAuth sign-in: it carries no signed query, and nothing happens without a
// session, so a stolen link alone cannot join anyone to a company.
const ACCEPT_SCRIPT = `
  ${SIGNED_QUERY_SCRIPT}
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  const error = document.getElementById("error");
  const form = document.getElementById("form");
  const nameRow = document.getElementById("name-row");
  const submit = document.getElementById("submit");
  const toggle = document.getElementById("toggle");
  const done = document.getElementById("done");
  let mode = "sign-in";

  if (!invitationId) error.textContent = "This link is missing its invitation id. Ask your admin to invite you again.";

  toggle.addEventListener("click", () => {
    mode = mode === "sign-in" ? "sign-up" : "sign-in";
    const signUp = mode === "sign-up";
    nameRow.hidden = !signUp;
    submit.textContent = signUp ? "Create account and join" : "Sign in and join";
    toggle.textContent = signUp ? "I already have an account" : "I am new to Stockroom";
    error.textContent = "";
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.textContent = "";
    if (!invitationId) return;
    const data = new FormData(form);
    const body = { email: data.get("email"), password: data.get("password") };
    if (mode === "sign-up") body.name = data.get("name");
    submit.disabled = true;
    try {
      await postJson(mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", body);
      await postJson("/api/auth/organization/accept-invitation", { invitationId });
      form.hidden = true;
      toggle.hidden = true;
      done.hidden = false;
    } catch (e) {
      error.textContent = e.message;
      submit.disabled = false;
    }
  });
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>${body}</main>
<script>${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only this page's own inline script and style may run, the page may only
      // talk to this origin, and no other site may frame it (clickjacking).
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<h1 id="title">Sign in</h1>
<p>Stockroom notes, for Claude and ChatGPT.</p>
<form id="form">
  <div id="name-row" hidden>
    <label for="name">Name</label>
    <input id="name" name="name" autocomplete="name" maxlength="100">
  </div>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
  <label for="password">Password (at least 10 characters)</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128">
  <button id="submit" type="submit">Sign in</button>
</form>
<button id="toggle" class="link" type="button">Create an account</button>
<div id="error" class="error" role="alert"></div>`,
    LOGIN_SCRIPT,
  );
}

export function chooseCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p>You belong to more than one company. This connection will only see the company you choose. To work in another one later, connect again and pick it.</p>
<div id="companies"></div>
<div id="error" class="error" role="alert"></div>`,
    CHOOSE_SCRIPT,
  );
}

export function acceptInvitationPage(): Response {
  return page(
    "Join a company on Stockroom",
    `<h1>Join a company</h1>
<p>You have been invited to a company on Stockroom. Sign in, or create an account with the email the invitation was sent to.</p>
<form id="form">
  <div id="name-row" hidden>
    <label for="name">Name</label>
    <input id="name" name="name" autocomplete="name" maxlength="100">
  </div>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
  <label for="password">Password (at least 10 characters)</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128">
  <button id="submit" type="submit">Sign in and join</button>
</form>
<button id="toggle" class="link" type="button">I am new to Stockroom</button>
<p id="done" hidden>You are in. Add the Stockroom server in Claude or ChatGPT, and choose this company while signing in.</p>
<div id="error" class="error" role="alert"></div>`,
    ACCEPT_SCRIPT,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to Stockroom",
    `<h1>Allow access?</h1>
<p><code id="client"></code> wants to use your Stockroom notes for your company.</p>
<p>Requested scopes: <code id="scopes"></code></p>
<button id="allow" type="button">Allow</button>
<button id="deny" class="secondary" type="button">Deny</button>
<div id="error" class="error" role="alert"></div>`,
    CONSENT_SCRIPT,
  );
}
