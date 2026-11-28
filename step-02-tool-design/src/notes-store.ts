/**
 * Notes storage in Workers KV.
 *
 * Why KV and not memory: Cloudflare runs many copies of this Worker, and any
 * copy can answer any request. A note kept in a variable would exist only in
 * the copy that created it, and would vanish when that copy is recycled. KV is
 * shared by every copy, so a note created by one request is visible to the next.
 *
 * KV is eventually consistent: a change can take up to a minute to reach other
 * regions. That is fine for notes. Business data moves to Postgres in step 5.
 */

/** A full note, stored as the KV value under `note:<id>`. */
export interface Note {
  id: string;
  account: string;
  text: string;
  createdAt: string;
}

/** A short form of a note, used in lists. */
export interface NoteSummary {
  id: string;
  account: string;
  preview: string;
  createdAt: string;
}

/**
 * Stored as KV metadata next to each key, so list_notes can show a summary of
 * every note from one `list()` call instead of reading each note separately.
 * KV metadata is capped at 1,024 bytes, which these short fields fit.
 */
type NoteMetadata = Omit<NoteSummary, "id">;

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 80;

// One KV list page holds up to 1,000 keys. A notes demo never needs more, and
// capping the scan keeps every call fast and inside the Worker's CPU limits.
const MAX_KEYS_SCANNED = 1000;

const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

function previewOf(text: string): string {
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text;
}

export async function createNote(kv: KVNamespace, account: string, text: string): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    account,
    text,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = {
    account,
    preview: previewOf(text),
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return kv.get<Note>(keyFor(id), "json");
}

export interface ListOptions {
  account?: string;
  limit: number;
  offset: number;
}

export interface ListResult {
  notes: NoteSummary[];
  total: number;
  nextOffset: number | null;
}

/**
 * Lists notes newest first, optionally only for one account (matched without
 * regard to case). Pagination uses a simple offset, so a learner can follow it.
 */
export async function listNotes(kv: KVNamespace, options: ListOptions): Promise<ListResult> {
  const page = await kv.list<NoteMetadata>({ prefix: KEY_PREFIX, limit: MAX_KEYS_SCANNED });

  const wanted = options.account?.toLowerCase();
  const all: NoteSummary[] = [];
  for (const key of page.keys) {
    if (!key.metadata) continue; // only notes written by createNote have metadata
    if (wanted && key.metadata.account.toLowerCase() !== wanted) continue;
    all.push({ id: key.name.slice(KEY_PREFIX.length), ...key.metadata });
  }

  // ISO timestamps sort correctly as strings; newest first.
  all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const notes = all.slice(options.offset, options.offset + options.limit);
  const end = options.offset + notes.length;
  return { notes, total: all.length, nextOffset: end < all.length ? end : null };
}

/** Returns false when there was no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(id));
  if (existing === null) return false;
  await kv.delete(keyFor(id));
  return true;
}
