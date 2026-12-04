/**
 * When waiting entries are sent (Herpetoverse mobile, offline mode spec
 * section 4 "When the connection returns" and section 7).
 *
 * Triggers: app open, return to the foreground (AppState -> active), and after
 * any real 2xx answer (apiClient's success hook, debounced so a screen's burst
 * of reads starts ONE flush). The flush's own requests never start another,
 * and a flush already running is shared, never doubled. While the app is open,
 * an entry waiting out its retry backoff gets a timer for when it is due.
 *
 * Only while signed in, and only the signed-in account's entries: the outbox
 * checks `isCurrent` before every send and each send re-reads the stored user
 * first, so an entry can never go out with another keeper's token. A 401 holds
 * the entries (the outbox does this); the keeper is signed out only by
 * apiClient's existing 401 handling, never by the flush itself.
 *
 * After a flush that sent something, `outbox:sent` fires so focused screens
 * refetch (useOutboxSent.ts): the server recalculates due dates, premolt and
 * reminders.
 */
import type { AxiosRequestConfig, InternalAxiosRequestConfig } from 'axios';
import { AppState } from 'react-native';
import {
  apiClient,
  clearOfflineCache,
  offlineAccountId,
  onApiSuccess,
  signedInAccountIdSync,
} from '../../services/api';
import { hvOutbox, OUTBOX_POST_TIMEOUT_MS } from './logs';
import { outboxEvents, OUTBOX_CHANGED, OUTBOX_SENT } from './events';
import type { FlushResult, OutboxEntry } from './outbox';
import { isAcceptedFeeding, isFedWhilePending } from './pending';

/** Quiet time after the last 2xx before a flush starts. */
export const FLUSH_DEBOUNCE_MS = 1500;

/** Marks the outbox's own sends, so their 2xx answers don't start another flush. */
const FLUSH_FLAG = 'offlineOutboxFlush';

const devLog = (what: string, err: unknown) => {
  if (typeof __DEV__ !== 'undefined' && __DEV__) console.warn(`[offline] ${what}`, err);
};

/** Thrown by a send when the signed-in account changed: the outbox holds (like a 401), counting no attempt. */
function accountChangedError() {
  return Object.assign(new Error('Signed-in account changed'), { response: { status: 401 } });
}

/**
 * What started a flush. `connection` = the connection has just been seen
 * working (a real 2xx, return to the foreground, account deletion): entries
 * waiting out a backoff are tried too, because the backoff only guessed when
 * the connection would return. Any other start (app open, the retry timer,
 * the signed-in user changing) respects the backoff. Every flush stops at the
 * first retry-class failure, so a dead connection costs one request, not one
 * per waiting entry.
 */
export type FlushMode = { connection?: boolean };

/**
 * Animals whose waiting accepted meal was sent in the last few minutes, so a
 * reminder button tapped right after the app-open flush sent it still counts
 * it (reminderAlreadyLogged). In memory only.
 */
const RECENT_MEAL_MS = 10 * 60 * 1000;
const recentlySentMeals = new Map<string, number>();

let inflight: Promise<FlushResult | null> | null = null;
let inflightConnection = false;
let rerun = false;
let triggersOn = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearTimer(t: ReturnType<typeof setTimeout> | null) {
  if (t) clearTimeout(t);
}

/** While the app is open, wake up when the earliest backed-off entry is due. */
async function scheduleRetry(accountId: string): Promise<void> {
  if (!triggersOn) return;
  clearTimer(retryTimer);
  retryTimer = null;
  try {
    const waiting = await hvOutbox.list(accountId);
    const now = Date.now();
    const next = waiting.reduce<number | null>(
      (min, e) => (e.nextTryAt > now && (min === null || e.nextTryAt < min) ? e.nextTryAt : min),
      null,
    );
    if (next === null || !triggersOn) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushOutbox();
    }, next - now + 50);
  } catch (e) {
    devLog('could not schedule a retry', e);
  }
}

async function runFlush(mode: FlushMode): Promise<FlushResult | null> {
  const accountId = await offlineAccountId();
  if (!accountId) return null; // signed out: entries stay held for their account
  const send = async (e: OutboxEntry) => {
    // Re-read the stored user right before sending: the request interceptor
    // attaches whatever token is stored NOW.
    if ((await offlineAccountId()) !== accountId) throw accountChangedError();
    const config: AxiosRequestConfig & { [FLUSH_FLAG]?: boolean } = {
      timeout: OUTBOX_POST_TIMEOUT_MS,
      [FLUSH_FLAG]: true,
    };
    const res = await apiClient.post(e.variables.path, e.variables.body, config);
    if (isAcceptedFeeding(e)) recentlySentMeals.set(e.animalId, Date.now());
    return res;
  };
  const result = await hvOutbox.flush(accountId, send, {
    isCurrent: () => signedInAccountIdSync() === accountId,
    ignoreBackoff: !!mode.connection,
    stopOnRetry: true,
  });
  if (result.sent > 0 || result.rejected > 0) outboxEvents.emit(OUTBOX_CHANGED);
  if (result.sent > 0) outboxEvents.emit(OUTBOX_SENT);
  void scheduleRetry(accountId);
  return result;
}

/**
 * Send what is waiting for the signed-in account, oldest first. Resolves to
 * null when signed out; never rejects (a storage failure is logged and the
 * next flush carries on from what is stored). A call while a flush is running
 * gets that flush's result.
 */
export function flushOutbox(mode: FlushMode = {}): Promise<FlushResult | null> {
  if (inflight) {
    // A flush that respects backoff can't stand in for "the connection is back":
    // run once more right after it.
    if (mode.connection && !inflightConnection) return inflight.then(() => flushOutbox(mode));
    return inflight;
  }
  rerun = false;
  inflightConnection = !!mode.connection;
  const p = runFlush(mode)
    .catch((e) => {
      devLog('flush failed', e);
      return null;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
      // A request succeeded while we were sending (entries may have been
      // queued meanwhile): go again once, debounced.
      if (rerun && triggersOn) {
        rerun = false;
        scheduleDebounced();
      }
    });
  inflight = p;
  return p;
}

function scheduleDebounced() {
  clearTimer(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void flushOutbox({ connection: true });
  }, FLUSH_DEBOUNCE_MS);
}

function onSuccess(config: InternalAxiosRequestConfig) {
  if ((config as InternalAxiosRequestConfig & { [FLUSH_FLAG]?: boolean })[FLUSH_FLAG]) return;
  if (inflight) {
    rerun = true;
    return;
  }
  scheduleDebounced();
}

/**
 * The signed-in user changed (the root layout's effect on the user id).
 * Screens showing waiting entries re-read them for whoever is signed in now,
 * and that account's held entries are sent. A sign-in is connection mode (the
 * sign-in request itself just succeeded, so entries waiting out a backoff go
 * too); the first run at start-up is the app-open flush and respects the
 * backoff. Signed out: nothing is sent (null).
 */
export function flushForSignedInUser(
  userId: string | null,
  opts: { appOpen: boolean },
): Promise<FlushResult | null> {
  outboxEvents.emit(OUTBOX_CHANGED);
  if (!userId) return Promise.resolve(null);
  return flushOutbox(opts.appOpen ? {} : { connection: true });
}

/**
 * Turn the triggers on (once, from the root layout). Flushes now (app open),
 * on every return to the foreground, and after 2xx answers. Returns the
 * function that turns them off.
 */
export function startOutboxFlushTriggers(): () => void {
  triggersOn = true;
  const offSuccess = onApiSuccess(onSuccess);
  const sub = AppState.addEventListener('change', (state) => {
    if (state === 'active') void flushOutbox({ connection: true });
    else {
      // Timers don't run in the background anyway; the next foreground flushes.
      clearTimer(retryTimer);
      retryTimer = null;
    }
  });
  void flushOutbox();
  return () => {
    triggersOn = false;
    offSuccess();
    sub.remove();
    clearTimer(debounceTimer);
    clearTimer(retryTimer);
    debounceTimer = null;
    retryTimer = null;
  };
}

/**
 * A reminder's Fed / Refused button was tapped (final review M1). True when
 * this phone already logged a meal for the animal: an accepted feeding is
 * waiting in the outbox (it is sent now, and the reminder action must NOT be
 * posted, or the animal gets two meals), or one was sent in the last few
 * minutes (the app-open flush can beat the button). False when signed out or
 * nothing is waiting; a waiting refusal doesn't count. Storage errors throw:
 * the caller then posts as before.
 */
export async function reminderAlreadyLogged(animalId: string): Promise<boolean> {
  const accountId = await offlineAccountId();
  if (!accountId) return false;
  const sentAt = recentlySentMeals.get(animalId);
  if (sentAt !== undefined && Date.now() - sentAt < RECENT_MEAL_MS) return true;
  const waiting = await hvOutbox.list(accountId);
  if (!isFedWhilePending(animalId, waiting)) return false;
  await flushOutbox({ connection: true });
  return true;
}

/**
 * Account deletion (spec section 9 call 7): first one attempt to send what is
 * waiting, then `DELETE /auth/me`, then this account's outbox and read cache
 * are cleared and the keeper is signed out. If the deletion fails (offline,
 * server error) it throws and nothing is cleared: the account still exists.
 */
export async function deleteAccountWithOutbox(logout: () => Promise<void>): Promise<void> {
  const accountId = await offlineAccountId();
  if (accountId) await flushOutbox({ connection: true });
  await apiClient.delete('/auth/me');
  if (accountId) {
    try {
      await hvOutbox.clearAccount(accountId);
    } catch (e) {
      devLog('could not clear the outbox', e);
    }
    await clearOfflineCache(accountId);
  }
  await logout();
  outboxEvents.emit(OUTBOX_CHANGED);
}
