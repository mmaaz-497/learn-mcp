/**
 * Notes storage in Workers KV, kept apart per company and per user.
 *
 * Every key starts with the owner's scope, built by tenant.ts from the
 * verified token: `org:<orgId>:user:<userId>:note:<noteId>`. Each function
 * takes that scope and only ever reads, lists or deletes keys under it, so one
 * user can never reach another user's notes, even by guessing a note id.
 *
 * Why KV and not memory: Cloudflare runs many copies of this Worker, and any
 * copy can answer any request, so data must live in a store every copy reads.
 * KV is eventually consistent (up to a minute), which is fine for notes.
 * Business data moves to Postgres in step 5.
 */

/** A full note, stored as the KV value. */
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

/** Stored as KV metadata, so a list needs one `list()` call, not one read per note. */
type NoteMetadata = Omit<NoteSummary, "id">;

const PREVIEW_LENGTH = 80;

// One KV list page holds up to 1,000 keys. A notes demo never needs more per
// user, and capping the scan keeps every call fast.
const MAX_KEYS_SCANNED = 1000;

/** The KV prefix for one user's notes, e.g. `org:abc:user:xyz:note:`. */
const notesPrefix = (scope: string) => `${scope}note:`;
const keyFor = (scope: string, id: string) => `${notesPrefix(scope)}${id}`;

function previewOf(text: string): string {
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text;
}

export async function createNote(kv: KVNamespace, scope: string, account: string, text: string): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), account, text, createdAt: new Date().toISOString() };
  const metadata: NoteMetadata = { account, preview: previewOf(text), createdAt: note.createdAt };
  await kv.put(keyFor(scope, note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(kv: KVNamespace, scope: string, id: string): Promise<Note | null> {
  return kv.get<Note>(keyFor(scope, id), "json");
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

/** Lists this user's notes newest first, optionally only for one account. */
export async function listNotes(kv: KVNamespace, scope: string, options: ListOptions): Promise<ListResult> {
  const prefix = notesPrefix(scope);
  const page = await kv.list<NoteMetadata>({ prefix, limit: MAX_KEYS_SCANNED });

  const wanted = options.account?.toLowerCase();
  const all: NoteSummary[] = [];
  for (const key of page.keys) {
    if (!key.metadata) continue;
    if (wanted && key.metadata.account.toLowerCase() !== wanted) continue;
    all.push({ id: key.name.slice(prefix.length), ...key.metadata });
  }

  all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const notes = all.slice(options.offset, options.offset + options.limit);
  const end = options.offset + notes.length;
  return { notes, total: all.length, nextOffset: end < all.length ? end : null };
}

/** Returns false when this user has no such note, so the tool can say so. */
export async function deleteNote(kv: KVNamespace, scope: string, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(scope, id));
  if (existing === null) return false;
  await kv.delete(keyFor(scope, id));
  return true;
}
