/**
 * Outbox events (Herpetoverse mobile). A tiny emitter, no dependency (the
 * same idea as authEvents in src/services/api.ts).
 *
 *  outbox:sent     a flush sent at least one entry: focused screens refetch,
 *                  so the server recalculates due dates, premolt and reminders.
 *  outbox:changed  the waiting or "couldn't be saved" lists changed: screens
 *                  showing pending rows re-read them (usePendingLogs).
 */
export const OUTBOX_SENT = 'outbox:sent';
export const OUTBOX_CHANGED = 'outbox:changed';

type Handler = () => void;
const handlers = new Map<string, Set<Handler>>();

export const outboxEvents = {
  on(event: string, fn: Handler): () => void {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event)!.add(fn);
    return () => outboxEvents.off(event, fn);
  },
  off(event: string, fn: Handler): void {
    handlers.get(event)?.delete(fn);
  },
  emit(event: string): void {
    // A copy, so a handler that unsubscribes while running can't skip another.
    [...(handlers.get(event) ?? [])].forEach((fn) => {
      try {
        fn();
      } catch {
        // One screen's refetch failing must not stop the others.
      }
    });
  },
};
