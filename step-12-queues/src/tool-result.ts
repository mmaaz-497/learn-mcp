/**
 * The two shapes every tool's reply is built from, in one place so the sales
 * tools and the company tools answer the same way.
 */

/**
 * A failure the caller can recover from: the model reads the text and decides
 * what to do next, instead of seeing an exception it cannot act on.
 */
export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Rows as readable JSON, next to the short summary in the text content. */
export function asText(rows: unknown): string {
  return JSON.stringify(rows, null, 2);
}
