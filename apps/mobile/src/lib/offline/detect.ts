// Offline mode (Tarantuverse mobile): detect.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line; pinned by
// apps/api/tests/test_offline_libs_in_sync.py.
// ---- shared below: keep identical in both copies ----
/**
 * Offline detection and the retry rule for queued creates.
 *
 * Pure: no axios import (axios errors are recognised by shape), no storage,
 * no clock. Spec 2026-12-01-offline-mode-design.md section 7 / 9 call 6.
 *
 * "Offline" = no response (network error / timeout), HTTP 502 / 503 / 504, or
 * the admin "Simulate offline" switch (`offlineSimulated === true`). A 401 is
 * NEVER offline: the existing sign-in handling owns it.
 */

type ErrLike = {
  isAxiosError?: boolean;
  code?: string;
  message?: string;
  response?: { status?: number; data?: unknown } | null;
  offlineSimulated?: boolean;
};

const OFFLINE_STATUSES = [502, 503, 504];
const RETRY_STATUSES = [408, 429, 502, 503, 504];

function asErr(err: unknown): ErrLike | null {
  return err !== null && typeof err === 'object' ? (err as ErrLike) : null;
}

/** HTTP status of an error, or null when the server never answered. */
function statusOf(e: ErrLike): number | null {
  const s = e.response?.status;
  return typeof s === 'number' ? s : null;
}

/** True when the phone could not reach the server (see the file header). */
export function isOfflineError(err: unknown): boolean {
  const e = asErr(err);
  if (!e) return false;
  if (e.offlineSimulated === true) return true;
  const status = statusOf(e);
  if (status !== null) return OFFLINE_STATUSES.includes(status);
  // No response. A request we cancelled ourselves never reached anyone, but
  // it is not evidence of being offline either.
  if (e.code === 'ERR_CANCELED') return false;
  if (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT') return true;
  // An axios error with no response is a network failure. Plain errors from
  // our own code (a TypeError, a bad parse) are not.
  return e.isAxiosError === true;
}

export type RetryClass = 'retry' | 'hold' | 'reject';

/**
 * What the outbox does with a failed create.
 *  retry  - keep the entry, try again later with backoff
 *  hold   - 401: keep it until the keeper signs in again
 *  reject - the server refused it: move it to "couldn't be saved"
 */
export function retryClass(err: unknown): RetryClass {
  const e = asErr(err);
  if (!e) return 'reject';
  if (e.offlineSimulated === true) return 'retry';
  const status = statusOf(e);
  if (status === 401) return 'hold';
  if (status !== null) return RETRY_STATUSES.includes(status) ? 'retry' : 'reject';
  // No response: a timeout / network failure (or our own cancel) is retried.
  if (e.code === 'ERR_CANCELED') return 'retry';
  return isOfflineError(err) ? 'retry' : 'reject';
}
