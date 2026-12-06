/**
 * Splitting a document into passages.
 *
 * WHY ONE RULE PER PASSAGE. A passage is the unit the search ranks, the unit
 * the model reads, and the unit an answer cites. Make it a whole document and
 * the citation ("see the discount policy") is no help and the embedding is an
 * average of six unrelated rules, close to nothing in particular. Make it a
 * sentence fragment and the rule loses the condition attached to it. A numbered
 * rule is the right size because the person who wrote the document already
 * decided it was one idea.
 *
 * So the format is deliberately dull: a `# Heading` for the title, then lines
 * that start with a number and a full stop. Everything else in the file is
 * ignored, which lets a document carry a sentence of context for a human
 * reader without that sentence turning into a passage nobody can cite.
 *
 * The rule's own number becomes the `line` in the citation, so "discounts,
 * line 3" is something the customer can look up in their own copy.
 */

/** A document bigger than this is a sign that something else was pasted in. */
export const MAX_PASSAGES = 60;
/** One rule longer than this is no longer one idea, and embeds poorly. */
export const MAX_PASSAGE_CHARS = 600;

export interface Passage {
  line: number;
  content: string;
}

export interface ParsedDocument {
  title: string;
  passages: Passage[];
}

/** A document that cannot be split into passages, with the reason to show. */
export class DocumentFormatError extends Error {}

const HEADING = /^#\s+(.+?)\s*$/;
const RULE = /^\s*(\d{1,3})\.\s+(.+?)\s*$/;

/**
 * Reads a document into a title and its numbered rules.
 *
 * The numbers must run 1, 2, 3 with nothing missing. That looks fussy, but the
 * number IS the citation: if a document jumps from 2 to 4, then "line 4" means
 * the third rule, and a person checking the answer against their own copy finds
 * the wrong one. Better to refuse the document than to cite it wrongly.
 */
export function parseDocument(text: string, fallbackTitle: string): ParsedDocument {
  const lines = text.split(/\r?\n/);
  let title = "";
  const passages: Passage[] = [];

  for (const line of lines) {
    const heading = HEADING.exec(line);
    if (heading?.[1] && !title) {
      title = heading[1];
      continue;
    }
    const rule = RULE.exec(line);
    if (!rule?.[1] || !rule[2]) continue;

    const number = Number(rule[1]);
    const content = rule[2];
    if (number !== passages.length + 1) {
      throw new DocumentFormatError(
        `The rules must be numbered 1, 2, 3 with none missing, because the number is the citation. ` +
          `Expected rule ${passages.length + 1} but found ${number}.`,
      );
    }
    if (content.length > MAX_PASSAGE_CHARS) {
      throw new DocumentFormatError(
        `Rule ${number} is ${content.length} characters. Keep each rule under ${MAX_PASSAGE_CHARS} ` +
          `so it stays one idea; split it into two rules.`,
      );
    }
    passages.push({ line: number, content });
  }

  if (passages.length === 0) {
    throw new DocumentFormatError(
      "No numbered rules were found. Each rule goes on its own line, starting with a number and a full stop, " +
        'like "1. A customer may be given up to 10 percent off.".',
    );
  }
  if (passages.length > MAX_PASSAGES) {
    throw new DocumentFormatError(
      `This document has ${passages.length} rules, and the limit is ${MAX_PASSAGES}. ` +
        "Split it into separate documents so each one can be replaced on its own.",
    );
  }

  return { title: title || fallbackTitle, passages };
}
