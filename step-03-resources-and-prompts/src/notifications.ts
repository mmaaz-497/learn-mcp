/**
 * Lets the tools tell clients that the list of note resources has changed,
 * without importing the handler from index.ts (which imports the tools, so a
 * direct import would be a circular dependency).
 *
 * index.ts plugs in `handler.notify.resourcesChanged` once, when the Worker
 * starts. This is wiring, not data: it holds no request, user or note, so it
 * does not break the "nothing about a request in module scope" rule.
 *
 * Why the notification does not reach every client: `handler.notify` only
 * writes to `subscriptions/listen` streams that are open on THIS copy of the
 * Worker. A client whose stream is open on another copy (or that has no stream
 * open) does not hear it, and simply sees the new list the next time it asks
 * for `resources/list`. That is fine for notes. Reaching every copy would need
 * a shared broadcaster such as a Durable Object (step 11) or Events (step 15).
 */
let notifyResourcesChanged: () => void = () => {};

export function setResourcesChangedNotifier(notify: () => void): void {
  notifyResourcesChanged = notify;
}

export function noteResourcesChanged(): void {
  notifyResourcesChanged();
}
