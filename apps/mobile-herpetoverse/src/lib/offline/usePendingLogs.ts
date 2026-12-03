/**
 * Waiting and refused outbox entries for the signed-in account, for screens
 * (offline mode spec section 7). Re-reads whenever the outbox changes
 * (`outbox:changed`: an entry queued, sent, refused or dismissed).
 *
 *   usePendingLogs()          every animal (Home's notice, Collection, Feeding Day)
 *   usePendingLogs(animalId)  one animal (its detail page)
 *
 * Pure helpers for what to show live in pending.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { offlineAccountId } from '../../services/api';
import { hvOutbox } from './logs';
import { outboxEvents, OUTBOX_CHANGED, OUTBOX_SENT } from './events';
import type { OutboxEntry, RejectedEntry } from './outbox';

export type PendingLogs = {
  pending: OutboxEntry[];
  rejected: RejectedEntry[];
  /** Remove one "couldn't be saved" entry (the keeper read it). */
  dismiss(id: string): void;
};

export function usePendingLogs(animalId?: string): PendingLogs {
  const [pending, setPending] = useState<OutboxEntry[]>([]);
  const [rejected, setRejected] = useState<RejectedEntry[]>([]);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const accountId = await offlineAccountId();
    if (!accountId) {
      if (alive.current) {
        setPending([]);
        setRejected([]);
      }
      return;
    }
    try {
      const [p, r] = await Promise.all([hvOutbox.list(accountId), hvOutbox.rejected(accountId)]);
      if (!alive.current) return;
      setPending(animalId ? p.filter((e) => e.animalId === animalId) : p);
      setRejected(animalId ? r.filter((e) => e.animalId === animalId) : r);
    } catch {
      // Unreadable storage: keep what is on screen.
    }
  }, [animalId]);

  useEffect(() => {
    alive.current = true;
    void load();
    const offChanged = outboxEvents.on(OUTBOX_CHANGED, () => void load());
    const offSent = outboxEvents.on(OUTBOX_SENT, () => void load());
    return () => {
      alive.current = false;
      offChanged();
      offSent();
    };
  }, [load]);

  const dismiss = useCallback((id: string) => {
    // Gone from the notice at once; storage follows.
    setRejected((prev) => prev.filter((e) => e.id !== id));
    void (async () => {
      const accountId = await offlineAccountId();
      if (!accountId) return;
      try {
        await hvOutbox.dismiss(accountId, id);
      } catch {
        // Couldn't write: it comes back on the next read, which is honest.
      }
      outboxEvents.emit(OUTBOX_CHANGED);
    })();
  }, []);

  return { pending, rejected, dismiss };
}
