/**
 * Refetch a focused screen after the outbox sent entries (`outbox:sent`), so
 * due dates, premolt and reminders come from the server again. Only while the
 * screen is focused; a screen that comes back into focus reloads anyway.
 */
import { useCallback, useRef } from 'react';
import { useFocusEffect } from 'expo-router';
import { outboxEvents, OUTBOX_SENT } from './events';

export function useRefetchOnOutboxSent(refetch: () => unknown): void {
  // Latest callback without re-subscribing on every render.
  const latest = useRef(refetch);
  latest.current = refetch;
  useFocusEffect(
    useCallback(() => outboxEvents.on(OUTBOX_SENT, () => void latest.current()), []),
  );
}
