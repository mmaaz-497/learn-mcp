/**
 * Turning text into numbers, so the database can find it by meaning.
 *
 * THE ONE RULE OF EMBEDDINGS: the question and the passages must be embedded by
 * the SAME model. An embedding is not a description of the text; it is a
 * position in one particular model's space, and two models put the same
 * sentence in completely different places. Mixing them does not fail loudly, it
 * just returns nonsense that looks like a ranked list, which is worse. That is
 * why the model and its size live here as constants, the column is declared
 * `vector(1024)` so the database refuses anything else, and every search
 * embeds its question through this same file.
 */

/** 1,024 numbers per text, which is what the `vector(1024)` column expects. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024;

/** Embeds a batch of texts, in order: result[i] belongs to texts[i]. */
export type Embedder = (texts: string[]) => Promise<number[][]>;

/** The model is asked for a batch at a time, not one text per request. */
const MAX_BATCH = 50;

/**
 * The real embedder: Workers AI through the `AI` binding.
 *
 * Workers AI's bge-m3 does two different jobs and has a different input shape
 * for each. `{ text }` asks for embeddings; `{ query, contexts }` asks it to
 * rerank. We always want the first, and the answer comes back as
 * `{ shape: [n, 1024], data: number[][] }`.
 */
export function workersAiEmbedder(ai: Ai): Embedder {
  return async (texts) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      const batch = texts.slice(i, i + MAX_BATCH);
      const result = await ai.run(EMBEDDING_MODEL, { text: batch });
      // The model's output type is a union (embeddings, a rerank answer, or an
      // async request id), so the shape is checked rather than assumed.
      const data = (result as { data?: number[][] }).data;
      if (!Array.isArray(data) || data.length !== batch.length) {
        throw new EmbeddingError(
          `${EMBEDDING_MODEL} returned ${Array.isArray(data) ? `${data.length} vectors` : "no vectors"} ` +
            `for ${batch.length} texts.`,
        );
      }
      vectors.push(...data);
    }
    return checkDimensions(vectors);
  };
}

/** The model gave back something the database cannot store, or nothing at all. */
export class EmbeddingError extends Error {}

/**
 * FAIL LOUDLY. A vector of the wrong length is a mismatch between the model and
 * the column, and the only safe moment to notice is before it is stored: once
 * saved, a wrong-sized vector is rejected by Postgres at INSERT, but a vector of
 * the RIGHT size from the WRONG model is accepted and silently ruins every
 * search that touches it. Checking here means one clear error instead of a
 * retrieval score that quietly got worse.
 */
export function checkDimensions(vectors: number[][]): number[][] {
  for (const [index, vector] of vectors.entries()) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(
        `Embedding ${index} has ${vector.length} numbers, but the vector column holds ` +
          `${EMBEDDING_DIMENSIONS}. The model and the column must agree.`,
      );
    }
    if (!vector.every((n) => Number.isFinite(n))) {
      throw new EmbeddingError(`Embedding ${index} contains a value that is not a finite number.`);
    }
  }
  return vectors;
}

/** Postgres reads a vector from its text form: "[0.1,-0.2,...]". */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// ---------------------------------------------------------------------------
// The test embedder
// ---------------------------------------------------------------------------

/**
 * A deterministic stand-in, so unit tests and CI need no network, no account
 * and no allowance. Selected by EMBEDDINGS=test; never used in production.
 *
 * BE HONEST ABOUT WHAT IT IS. A hash of the whole string would be deterministic
 * and useless: two texts about the same rule would land in unrelated places, so
 * the question set would measure nothing. So this is a hashing bag-of-words
 * embedder: each word is hashed into one of the 1,024 slots and adds its weight
 * there, then the vector is scaled to length 1 so cosine distance works. Texts
 * that share words come out close; texts that share none come out far apart.
 *
 * That is similarity by WORDS, not by meaning. It cannot tell that "PO" and
 * "purchase order" are the same thing, which is the whole reason the real model
 * exists. What it does do is let CI prove the machinery still works: the right
 * passage is still reachable, the threshold still abstains, and one company's
 * search still never reaches another's passages. The number that goes in
 * NOTES.md comes from a run against the real model.
 */
export function testEmbedder(): Embedder {
  return async (texts) => checkDimensions(texts.map(embedByWords));
}

function embedByWords(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    // Rarer words should count for more, so a shared "the" matters less than a
    // shared "restocking". Length is a crude stand-in for rarity, which is all
    // a test embedder needs.
    const weight = 1 + Math.min(word.length, 12) / 4;
    add(vector, hash(word), weight);
    // A second slot per word, from a different seed, so two different words
    // colliding in one slot do not become the same word.
    add(vector, hash(`${word}#2`), weight / 2);
  }
  // Scale to length 1. Cosine distance ignores length, but a zero-length vector
  // has no direction at all, so empty text gets one fixed non-zero slot.
  const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}

/** Adds `weight` to the slot a hash lands in. Written out so the index access
 *  is a plain number and the array is never read as possibly-missing. */
function add(vector: number[], hashed: number, weight: number): void {
  const slot = hashed % EMBEDDING_DIMENSIONS;
  vector[slot] = (vector[slot] ?? 0) + weight;
}

/** FNV-1a, 32-bit: small, deterministic, and the same in Node and the Worker. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

// ---------------------------------------------------------------------------
// Choosing one
// ---------------------------------------------------------------------------

/**
 * The embedder for this run. EMBEDDINGS=test picks the deterministic one, which
 * is how the tests and CI avoid the network; anything else uses the real model.
 *
 * The default is the real model on purpose: a typo in the variable name must
 * leave the server working correctly and cost a little, not leave it running
 * quietly on fake vectors.
 */
export function embedderFor(env: { AI: Ai; EMBEDDINGS?: string }): Embedder {
  return env.EMBEDDINGS === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}
