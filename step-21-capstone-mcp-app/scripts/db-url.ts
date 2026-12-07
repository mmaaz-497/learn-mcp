/**
 * Reads one value out of the environment, or out of .dev.vars.
 *
 * Shared by the scripts that run from Node (migrations, the connector role,
 * the seed), so the Neon connection strings live in exactly one place and
 * never have to be typed on a command line, where a shell would remember them.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED, type TenantDatabase } from "./tenant-databases.ts";

export const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const devVarsPath = join(projectRoot, ".dev.vars");

export function fromDevVars(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  let devVars: string;
  try {
    devVars = readFileSync(devVarsPath, "utf8");
  } catch {
    return undefined;
  }
  for (const line of devVars.split("\n")) {
    const match = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`).exec(line);
    if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
  }
  return undefined;
}

export function requireDevVar(name: string, hint: string): string {
  const value = fromDevVars(name);
  if (!value || value.startsWith("PASTE") || value.startsWith("replace-")) {
    throw new Error(`${name} is not set in .dev.vars. ${hint}`);
  }
  return value;
}

/** Writes a value into .dev.vars without printing it. */
export function setDevVar(name: string, value: string): void {
  const devVars = readFileSync(devVarsPath, "utf8");
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^\\s*${name}\\s*=.*$`, "m");
  writeFileSync(devVarsPath, pattern.test(devVars) ? devVars.replace(pattern, line) : `${devVars.trimEnd()}\n${line}\n`);
}

/**
 * Step 18: which Neon branch this command acts on.
 *   (nothing)              dev              the `dev` branch, for local work and tests
 *   `staging` / `--staging` staging         the `staging` branch
 *   `prod` / `--prod`      production       the `main` branch (production)
 * Staging's .dev.vars names end in _STAGING where production's end in _PROD,
 * so one script serves both and never mixes their connection strings.
 */
export type Target = "dev" | "staging" | "production";

export function target(): Target {
  if (process.argv.includes("staging") || process.argv.includes("--staging")) return "staging";
  if (process.argv.includes("prod") || process.argv.includes("--prod")) return "production";
  return "dev";
}

/** For log lines: "dev", "STAGING" or "PRODUCTION". */
export function targetLabel(): string {
  const t = target();
  return t === "dev" ? "dev" : t.toUpperCase();
}

/** Turns a production .dev.vars name (..._PROD) into staging's (..._STAGING) when staging is the target. */
export function forTarget(prodVarName: string): string {
  return target() === "staging" ? prodVarName.replace(/_PROD$/, "_STAGING") : prodVarName;
}

/**
 * The OWNER connection string for the branch this command targets. Only the
 * scripts in this folder ever connect as the owner; the Worker always goes
 * through Hyperdrive as the connector role.
 */
export function ownerUrl(): string {
  return targetsProd()
    ? requireDevVar(forTarget("DATABASE_URL_PROD"), `Paste the ${target()} branch's owner connection string into .dev.vars.`)
    : requireDevVar("DATABASE_URL", "Paste the dev branch connection string into .dev.vars.");
}

/**
 * The CONNECTOR connection string: the least-privilege role the Worker uses.
 *
 * Scripts that only move business rows around use this rather than the owner,
 * because Neon's `neondb_owner` has the BYPASSRLS attribute. BYPASSRLS beats
 * `FORCE ROW LEVEL SECURITY`: as the owner, every policy is simply skipped and
 * a query sees every company's rows at once. Running as the connector keeps
 * even an administrative script inside the same boundary the tools live in.
 */
export function connectorUrl(db: TenantDatabase = SHARED): string {
  return targetsProd()
    ? requireDevVar(forTarget(db.prodVar), `Run \`npm run create:role -- ${target() === "staging" ? "staging" : "prod"}\` first.`)
    : requireDevVar(db.localVar, "Run `npm run create:role` first.");
}

/** True when this command acts on a DEPLOYED branch (staging or production), not dev. */
export function targetsProd(): boolean {
  return target() !== "dev";
}

/** Swaps the credentials in a connection string, keeping host and database. */
export function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = encodeURIComponent(user);
  parsed.password = encodeURIComponent(password);
  return parsed.toString();
}
