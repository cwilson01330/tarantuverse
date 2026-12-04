/**
 * Log creates through the offline outbox (Herpetoverse mobile, offline mode
 * spec sections 4, 5, 7 and 9). Mirrors apps/mobile/src/lib/offline/logs.ts.
 *
 * Every in-scope create goes through `queueLog` (one animal) or
 * `queueBulkFeedings` (Feeding Day) instead of posting directly. Screens call
 * them through the helpers in src/lib/animals.ts (createFeeding,
 * quickFeedAnimal, bulkFeedAnimals).
 *
 *  - Online: the same request as before plus a `client_id`, sent at once with
 *    an 8 s timeout. The result and every error are exactly what the plain
 *    post gave, so callers keep their existing handling.
 *  - Offline (no response, timeout, 502/503/504, Simulate offline): the entry
 *    is saved on the phone under the signed-in account and `{ queued: true }`
 *    comes back. The caller then shows QUEUED_TOAST (`notifyQueued`).
 *  - If the phone can't store it either, NotSavedError: the caller must tell
 *    the keeper the entry was NOT saved. Nothing is ever dropped silently.
 *
 * `label` (or `labels` per animal for Feeding Day) is the animal's name, kept
 * with a queued entry only so the "couldn't be saved" notice can name it;
 * it is never sent.
 *
 * The id sent as `client_id` is the outbox entry id, so a request that reached
 * the server but timed out on the phone replays to the same row when the
 * outbox sends it again (the server answers a known client_id with the first
 * row). Callers that can be pressed twice pass `clientId` from
 * `useAttemptIds` (attempts.ts) so a second press reuses it too.
 *
 * Sending waiting entries lives in flushTriggers.ts; showing them in
 * pending.ts + usePendingLogs.ts.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient, offlineAccountId } from '../../services/api';
import { isOfflineError } from './detect';
import { createOutbox, newClientId, type OutboxEntry } from './outbox';
import { outboxEvents, OUTBOX_CHANGED } from './events';
import { QUEUED_TOAST } from './pending';

/** Creates that may be queued time out after 8 s; GETs keep apiClient's 30 s. */
export const OUTBOX_POST_TIMEOUT_MS = 8000;

/** This app's outbox (per account, in AsyncStorage). */
// Date.now looked up on each call (not captured once), so a mocked clock applies.
export const hvOutbox = createOutbox(AsyncStorage, () => Date.now(), 'hv');

/** Herpetoverse's logs. 'shed' and 'weight' go through the outbox from Task 9. */
export type LogKind = 'feeding' | 'shed' | 'weight';

export type QueueLogResult = {
  /** true = saved on this phone, to be sent later; false = saved on the server. */
  queued: boolean;
  /** The server's answer (response.data) when sent online. */
  result?: unknown;
  /** The client_id used (also the outbox entry id when queued). */
  clientId?: string;
};

/** The phone could not store an entry made offline: it was NOT saved anywhere. */
export class NotSavedError extends Error {
  constructor(message = "Not saved: this phone couldn't store the entry. Try again when you're back online.") {
    super(message);
    this.name = 'NotSavedError';
  }
}

/** Shows the "Saved on this phone" toast after a queued save; nothing after an online one. */
export function notifyQueued(res: { queued: boolean }, show: (text: string) => void): void {
  if (res.queued) show(QUEUED_TOAST);
}

function withoutUndefined(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) if (v !== undefined) out[k] = v;
  return out;
}

/** The animal's name for the entry (OutboxEntry.label): trimmed, or nothing. */
function cleanLabel(label: string | undefined): { label?: string } {
  const t = typeof label === 'string' ? label.trim() : '';
  return t ? { label: t } : {};
}

async function addEntry(e: Omit<OutboxEntry, 'attempts' | 'nextTryAt'>): Promise<boolean> {
  try {
    await hvOutbox.add(e);
    return true;
  } catch (err) {
    if (typeof __DEV__ !== 'undefined' && __DEV__) console.warn('[offline] could not store an outbox entry', err);
    return false;
  }
}

/**
 * Create one log entry for one animal: send it now, or keep it on the phone
 * when offline. `path` is the create route the screen used before
 * (`/animals/{id}/feedings`, `/animals/{id}/quick-feed`); `body` is the body
 * it sent, which carries its own date (fed_at) wherever the route takes one,
 * so a late send keeps the time the keeper logged. Quick-feed's ONLINE body
 * carries no date (the server stamps "now"); `opts.queuedBody` adds fields to
 * the QUEUED entry only, so a quick-feed made offline keeps the time of the tap.
 */
export async function queueLog(
  kind: LogKind,
  animalId: string,
  path: string,
  body: object,
  opts?: { clientId?: string; queuedBody?: Record<string, unknown>; label?: string },
): Promise<QueueLogResult> {
  const clientId = opts?.clientId ?? newClientId();
  const sent = { ...(body as Record<string, unknown>), client_id: clientId };
  // Whose entry this is: read BEFORE posting, so it is filed under the account
  // that made it even if the keeper switches accounts while the request is out.
  const accountId = await offlineAccountId();
  try {
    const res = await apiClient.post(path, sent, { timeout: OUTBOX_POST_TIMEOUT_MS });
    return { queued: false, result: res.data, clientId };
  } catch (err) {
    if (!isOfflineError(err)) throw err; // a real answer from the server: unchanged handling
    if (!accountId) throw err; // signed out: nowhere to keep it
    // Another account is signed in now: this entry must not be queued under it.
    if ((await offlineAccountId()) !== accountId) throw new NotSavedError();
    const ok = await addEntry({
      id: clientId,
      accountId,
      app: 'hv',
      mutationKey: [kind, 'create'],
      animalId,
      ...cleanLabel(opts?.label),
      variables: { path, body: withoutUndefined({ ...sent, ...opts?.queuedBody }) },
      createdAt: Date.now(),
    });
    if (!ok) throw new NotSavedError();
    outboxEvents.emit(OUTBOX_CHANGED);
    return { queued: true, clientId };
  }
}

export type BulkFeedingBody = {
  animal_ids: string[];
  accepted: boolean;
  food_type?: string | null;
  food_size?: string | null;
  quantity?: number | null;
  notes?: string | null;
};

export type BulkFeedingResult = {
  created_count: number;
  created_ids: string[];
  skipped: unknown[];
  /** Ids whose feeding pause was cleared because the animal ate. */
  resumed_ids: string[];
};

export type QueueBulkResult =
  | { queued: false; result: BulkFeedingResult }
  | { queued: true; queuedIds: string[]; notSavedIds: string[] };

/**
 * Feeding Day (spec section 9 call 1). Online: `POST /animals/bulk-feedings`
 * exactly as before plus `client_ids`. Offline: one outbox entry per animal on
 * `/animals/{id}/feedings`, each with the client_id the bulk request carried,
 * so a bulk that did reach the server replays cleanly and one refused animal
 * (died, transferred, gone) fails alone in "couldn't be saved".
 *
 * `notSavedIds` = animals the phone could not store (tell the keeper).
 */
export async function queueBulkFeedings(
  body: BulkFeedingBody,
  opts?: { clientIds?: Record<string, string>; labels?: Record<string, string> },
): Promise<QueueBulkResult> {
  const ids = Array.from(new Set(body.animal_ids));
  const clientIds: Record<string, string> = {};
  for (const id of ids) clientIds[id] = opts?.clientIds?.[id] ?? newClientId();
  // The moment of the tap: a queued entry must not take the time it is sent.
  const loggedAt = new Date().toISOString();
  const accountId = await offlineAccountId(); // before posting, as in queueLog
  try {
    const res = await apiClient.post<BulkFeedingResult>(
      '/animals/bulk-feedings',
      { ...body, client_ids: clientIds },
      { timeout: OUTBOX_POST_TIMEOUT_MS },
    );
    return { queued: false, result: res.data };
  } catch (err) {
    if (!isOfflineError(err)) throw err;
    if (!accountId) throw err;
    if ((await offlineAccountId()) !== accountId) throw new NotSavedError();
    const queuedIds: string[] = [];
    const notSavedIds: string[] = [];
    const createdAt = Date.now();
    for (const [i, id] of ids.entries()) {
      const single = withoutUndefined({
        fed_at: loggedAt,
        accepted: body.accepted,
        food_type: body.food_type ?? undefined,
        food_size: body.food_size ?? undefined,
        // The bulk route's default is 1; only a real count is carried over.
        quantity: typeof body.quantity === 'number' ? body.quantity : undefined,
        notes: body.notes ?? undefined,
        client_id: clientIds[id],
      });
      const ok = await addEntry({
        id: clientIds[id],
        accountId,
        app: 'hv',
        mutationKey: ['feeding', 'create'],
        animalId: id,
        ...cleanLabel(opts?.labels?.[id]),
        variables: { path: `/animals/${id}/feedings`, body: single },
        // Keeps the batch's order when sent (oldest first).
        createdAt: createdAt + i,
      });
      (ok ? queuedIds : notSavedIds).push(id);
    }
    if (queuedIds.length) outboxEvents.emit(OUTBOX_CHANGED);
    return { queued: true, queuedIds, notSavedIds };
  }
}
