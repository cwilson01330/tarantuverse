/**
 * One client_id per save attempt (double-tap protection).
 *
 * Production saw a keeper save the same feeding twice, 6 seconds apart. A
 * save keeps ONE client_id: it is made when the save starts and reused when
 * the same button or form is pressed again while that save is in flight or
 * shortly after it finished, so the server answers the second press with the
 * first row instead of writing another.
 *
 *  - Forms (LogFeedingScreen): `reuseMs: Infinity` - every retry from the
 *    same form instance reuses the id. A new form instance gets a new id.
 *  - One-tap buttons (Home, Collection, Feeding Day, animal detail, shared
 *    collection, first feeding card): reuse for QUICK_REUSE_MS after the save
 *    settles. These screens stay mounted for days, so a press next week is a
 *    new feeding.
 *
 * The key names the button: animal + outcome (Fed and Refused are different
 * feedings).
 */
import { useRef } from 'react';
import { newClientId } from './outbox';

/** How long a one-tap button keeps its client_id after the save finished. */
export const QUICK_REUSE_MS = 2 * 60 * 1000;

export type AttemptIds = {
  /** The client_id for this button / form: the last one while it is still reusable, else a new one. */
  idFor(key: string): string;
  /** The save finished (saved, queued or failed): the reuse window starts now. */
  settle(key: string): void;
};

export function createAttemptIds(opts?: { reuseMs?: number; now?: () => number }): AttemptIds {
  const reuseMs = opts?.reuseMs ?? QUICK_REUSE_MS;
  const now = opts?.now ?? Date.now;
  const byKey = new Map<string, { id: string; settledAt: number | null }>();
  return {
    idFor(key) {
      const prev = byKey.get(key);
      if (prev && (prev.settledAt === null || now() - prev.settledAt < reuseMs)) return prev.id;
      const id = newClientId();
      byKey.set(key, { id, settledAt: null });
      return id;
    },
    settle(key) {
      const prev = byKey.get(key);
      if (prev) prev.settledAt = now();
    },
  };
}

/** One AttemptIds per mounted screen / form instance. */
export function useAttemptIds(reuseMs?: number): AttemptIds {
  const ref = useRef<AttemptIds | null>(null);
  if (!ref.current) ref.current = createAttemptIds({ reuseMs });
  return ref.current;
}
