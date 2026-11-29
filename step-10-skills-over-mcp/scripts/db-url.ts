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
 * The OWNER connection string for the branch this command targets: the dev
 * branch by default, the production branch when the command line says `prod`
 * or `--prod`. Only the scripts in this folder ever connect as the owner; the
 * Worker always goes through Hyperdrive as the connector role.
 */
export function ownerUrl(): string {
  const wantsProd = process.argv.includes("prod") || process.argv.includes("--prod");
  return wantsProd
    ? requireDevVar("DATABASE_URL_PROD", "Paste the step-10 branch connection string into .dev.vars.")
    : requireDevVar("DATABASE_URL", "Paste the step-10-dev branch connection string into .dev.vars.");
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
    ? requireDevVar(db.prodVar, "Run `npm run create:role -- prod` first.")
    : requireDevVar(db.localVar, "Run `npm run create:role` first.");
}

/** True when this command was asked to act on the production branch. */
export function targetsProd(): boolean {
  return process.argv.includes("prod") || process.argv.includes("--prod");
}

/** Swaps the credentials in a connection string, keeping host and database. */
export function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = encodeURIComponent(user);
  parsed.password = encodeURIComponent(password);
  return parsed.toString();
}
