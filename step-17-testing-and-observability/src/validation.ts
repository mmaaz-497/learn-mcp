/*
 * Step 16: small input checks shared by several tools. Every tool input is
 * already a Zod schema with lengths, ranges and enums; these are the checks a
 * plain regex or length cannot express.
 */

/** True for a YYYY-MM-DD string that names a day that exists (no 2026-02-30, no 2026-13-45). */
export function isRealDate(text: string): boolean {
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

/**
 * Control characters: everything below a space except tab, newline and
 * carriage return, plus DEL. They are invisible in a chat, so they can hide
 * text from a person reviewing it while a model still reads it, and they break
 * log lines. Built from escapes so this source file stays plain text.
 */
export const CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]");
