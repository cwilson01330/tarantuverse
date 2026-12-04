// Offline mode (Tarantuverse mobile): outbox.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line; pinned by
// apps/api/tests/test_offline_libs_in_sync.py.
// ---- shared below: keep identical in both copies ----
import { retryClass } from './detect';
import type { KVStorage } from './cache';

/**
 * Offline outbox: log entries made without a connection, kept on the phone
 * and sent later, oldest first, with retry backoff.
 *
 * Pure TypeScript over an injected `KVStorage` and an injected clock. Nothing
 * is wired into screens here; callers pass `send` (which posts the entry and
 * rejects with the axios-shaped error) to `flush`.
 *
 * Layout in storage, per app + account (account is URI-encoded):
 *   offline_outbox_v1:{app}:{account}:queue     JSON OutboxEntry[]   (waiting to send)
 *   offline_outbox_v1:{app}:{account}:rejected  JSON RejectedEntry[] (couldn't be saved)
 * Everything lives in storage; only the in-flight flush lock is in memory.
 *
 * Every change to an account's lists is a read-modify-write run through one
 * queue per account, so an entry `add`ed while a flush is sending is never
 * overwritten. `flush` does not hold that queue while it sends: it works from
 * a snapshot and applies each outcome to the fresh list by entry id.
 *
 * Backoff: when a send fails with a retryable error, `attempts` goes up by one
 * and `nextTryAt = now + min(2^attempts * 15 s, 15 min)` using the NEW
 * attempts value (1 -> 30 s, 2 -> 60 s, 3 -> 2 min, ... 6+ -> 15 min). An
 * entry whose `nextTryAt` is more than the 15 min cap ahead of now can only
 * come from a phone clock that was set back, so it counts as due.
 *
 * CALLERS MUST:
 * - pass `opts.isCurrent = () => signedInAccountId() === accountId` to `flush`.
 *   It is checked before EACH send; when it turns false flush stops with
 *   `held: true` and changes nothing (no attempt counted), so a later send can
 *   never go out with another keeper's token.
 * - catch rejections from `add`, `flush`, `dismiss` and `clearAccount`. They
 *   throw on a storage failure or on unreadable stored data (which is never
 *   overwritten); `flush` can reject part-way, after some entries were sent,
 *   and the next flush simply carries on from what is stored.
 */

export type OutboxApp = 'tv' | 'hv';

export type OutboxEntry = {
  /** = client_id, a UUID v4; the server de-duplicates a replayed create on it. */
  id: string;
  accountId: string;
  app: OutboxApp;
  /** e.g. ['feeding', 'create'] */
  mutationKey: readonly string[];
  animalId: string;
  /**
   * The animal's name when the entry was made, for the "couldn't be saved"
   * notice (a died or transferred animal is no longer in the lists the notice
   * could look it up in). Never sent. Older entries have none.
   */
  label?: string;
  variables: { path: string; body: Record<string, unknown> };
  createdAt: number;
  attempts: number;
  nextTryAt: number;
  lastError?: string;
};

export type RejectedEntry = OutboxEntry & { message: string };

export type FlushResult = { sent: number; rejected: number; held: boolean };

export type FlushOptions = {
  isCurrent?: () => boolean;
  /**
   * Try entries even when their `nextTryAt` is still in the future. For a flush
   * started because the connection just came back (a real 2xx, the app coming
   * to the foreground, account deletion): the backoff was only a guess at when
   * the connection would return.
   */
  ignoreBackoff?: boolean;
  /**
   * Stop the flush (`held: false`) at the first retry-class failure, after
   * recording that entry's backoff, instead of trying every later entry while
   * the connection is still down. Rejects (the server said no) still carry on.
   */
  stopOnRetry?: boolean;
};

export type Outbox = {
  add(e: Omit<OutboxEntry, 'attempts' | 'nextTryAt'>): Promise<void>;
  list(accountId: string): Promise<OutboxEntry[]>;
  rejected(accountId: string): Promise<RejectedEntry[]>;
  dismiss(accountId: string, id: string): Promise<void>;
  flush(
    accountId: string,
    send: (e: OutboxEntry) => Promise<unknown>,
    opts?: FlushOptions,
  ): Promise<FlushResult>;
  clearAccount(accountId: string): Promise<void>;
};

const ROOT = 'offline_outbox_v1';
const BACKOFF_BASE_MS = 15_000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;
export const GENERIC_REJECT_MESSAGE = "The server couldn't accept this entry.";

/** RFC 4122 v4 UUID. No dependency: crypto.getRandomValues if present, else Math.random. */
export function newClientId(): string {
  const bytes = new Array<number>(16);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c && typeof c.getRandomValues === 'function') {
    const buf = c.getRandomValues(new Uint8Array(16));
    for (let i = 0; i < 16; i++) bytes[i] = buf[i];
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.map((b) => b.toString(16).padStart(2, '0'));
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
}

// One queue per lock key (same idea as cache.ts), so read-modify-writes of a
// list can't interleave.
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(lockKey: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(lockKey) ?? Promise.resolve();
  const next = prev.then(job, job);
  const tail = next.catch(() => undefined);
  queues.set(lockKey, tail);
  void tail.then(() => {
    if (queues.get(lockKey) === tail) queues.delete(lockKey);
  });
  return next;
}

// Flushes in flight, by storage prefix + account (the only in-memory state).
const flushing = new Set<string>();

function isEntry(x: unknown): x is OutboxEntry {
  return !!x && typeof x === 'object' && typeof (x as OutboxEntry).id === 'string';
}

/** Read a list. `strict` (used before writing) throws on damaged data instead of treating it as empty, so a write can't wipe entries. */
async function readList<T>(storage: KVStorage, key: string, strict: boolean): Promise<T[]> {
  const raw = await storage.getItem(key);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not a list');
    return parsed.filter(isEntry) as unknown as T[];
  } catch (err) {
    if (strict) throw new Error(`Outbox data at ${key} is unreadable`);
    return [];
  }
}

function sortOldestFirst<T extends OutboxEntry>(list: T[]): T[] {
  // Stable: equal createdAt keeps insertion order.
  return list
    .map((e, i) => [e, i] as const)
    .sort((a, b) => a[0].createdAt - b[0].createdAt || a[1] - b[1])
    .map(([e]) => e);
}

type ErrLike = { message?: unknown; response?: { data?: unknown } };

function detailOf(err: unknown): string | null {
  const d = (err as ErrLike | null)?.response?.data;
  const detail = d && typeof d === 'object' ? (d as { detail?: unknown }).detail : undefined;
  if (typeof detail === 'string') return detail.trim() ? detail : null;
  if (Array.isArray(detail)) {
    // FastAPI 422: [{ loc, msg, type }, ...]
    const msgs = detail
      .map((d) => (d && typeof d === 'object' ? (d as { msg?: unknown }).msg : undefined))
      .filter((m): m is string => typeof m === 'string' && m.trim() !== '');
    return msgs.length ? msgs.join('; ') : null;
  }
  return null;
}

function describeError(err: unknown): string {
  const detail = detailOf(err);
  if (detail) return detail;
  const m = (err as ErrLike | null)?.message;
  return typeof m === 'string' && m ? m : 'Could not reach the server';
}

export function createOutbox(storage: KVStorage, now: () => number, app: OutboxApp): Outbox {
  const prefixOf = (accountId: string) => `${ROOT}:${app}:${encodeURIComponent(accountId)}:`;
  const queueKey = (accountId: string) => `${prefixOf(accountId)}queue`;
  const rejectedKey = (accountId: string) => `${prefixOf(accountId)}rejected`;

  /** Run `fn` over this account's two lists; writes only the lists it changes. */
  function mutate<T>(
    accountId: string,
    fn: (lists: { queue: OutboxEntry[]; rejected: RejectedEntry[] }) => T,
  ): Promise<T> {
    return serialized(prefixOf(accountId), async () => {
      const queue = await readList<OutboxEntry>(storage, queueKey(accountId), true);
      const rejected = await readList<RejectedEntry>(storage, rejectedKey(accountId), true);
      const before = [JSON.stringify(queue), JSON.stringify(rejected)];
      const result = fn({ queue, rejected });
      // Rejected first: if the second write fails an entry may be in both
      // lists (harmless, the id is unique) but is never in neither.
      if (JSON.stringify(rejected) !== before[1]) await storage.setItem(rejectedKey(accountId), JSON.stringify(rejected));
      if (JSON.stringify(queue) !== before[0]) await storage.setItem(queueKey(accountId), JSON.stringify(queue));
      return result;
    });
  }

  return {
    async add(e) {
      if (e.app !== app) throw new Error(`Outbox entry is for app ${e.app}, this outbox is ${app}`);
      if (!e.id || !e.accountId) throw new Error('Outbox entry needs an id and an account');
      await mutate(e.accountId, ({ queue }) => {
        if (queue.some((q) => q.id === e.id)) return; // same client_id: already waiting
        queue.push({ ...e, attempts: 0, nextTryAt: 0 });
      });
    },

    async list(accountId) {
      return sortOldestFirst(
        await serialized(prefixOf(accountId), () => readList<OutboxEntry>(storage, queueKey(accountId), false)),
      );
    },

    async rejected(accountId) {
      return sortOldestFirst(
        await serialized(prefixOf(accountId), () => readList<RejectedEntry>(storage, rejectedKey(accountId), false)),
      );
    },

    async dismiss(accountId, id) {
      await mutate(accountId, ({ rejected }) => {
        const at = rejected.findIndex((r) => r.id === id);
        if (at >= 0) rejected.splice(at, 1);
      });
    },

    async flush(accountId, send, opts) {
      const lock = prefixOf(accountId);
      if (flushing.has(lock)) return { sent: 0, rejected: 0, held: false };
      flushing.add(lock);
      const result: FlushResult = { sent: 0, rejected: 0, held: false };
      try {
        const snapshot = sortOldestFirst(
          await serialized(lock, () => readList<OutboxEntry>(storage, queueKey(accountId), false)),
        );
        for (const entry of snapshot) {
          // Skip what is not due, what was cleared mid-flush, and what is not this account's.
          if (entry.accountId !== accountId) continue;
          // Not due yet, unless the wait is longer than the cap allows (clock set back).
          if (!opts?.ignoreBackoff && entry.nextTryAt > now() && entry.nextTryAt <= now() + BACKOFF_MAX_MS) continue;
          const live = await serialized(lock, () => readList<OutboxEntry>(storage, queueKey(accountId), false));
          const current = live.find((q) => q.id === entry.id);
          if (!current) continue;
          if (opts?.isCurrent && !opts.isCurrent()) {
            result.held = true; // the signed-in account changed: send nothing more
            break;
          }
          try {
            await send(current);
          } catch (err) {
            const cls = retryClass(err);
            if (cls === 'hold') {
              result.held = true;
              break;
            }
            if (cls === 'retry') {
              const at = now();
              await mutate(accountId, ({ queue }) => {
                const q = queue.find((x) => x.id === entry.id);
                if (!q) return;
                q.attempts += 1;
                q.nextTryAt = at + Math.min(Math.pow(2, q.attempts) * BACKOFF_BASE_MS, BACKOFF_MAX_MS);
                q.lastError = describeError(err);
              });
              if (opts?.stopOnRetry) break;
              continue;
            }
            const message = detailOf(err) ?? GENERIC_REJECT_MESSAGE;
            const moved = await mutate(accountId, ({ queue, rejected }) => {
              const at = queue.findIndex((x) => x.id === entry.id);
              if (at < 0) return false;
              const [q] = queue.splice(at, 1);
              // The rejected write may already have landed on an earlier try.
              if (!rejected.some((r) => r.id === q.id)) {
                rejected.push({ ...q, lastError: describeError(err), message });
              }
              return true;
            });
            if (moved) result.rejected += 1;
            continue;
          }
          const removed = await mutate(accountId, ({ queue }) => {
            const at = queue.findIndex((x) => x.id === entry.id);
            if (at < 0) return false;
            queue.splice(at, 1);
            return true;
          });
          if (removed) result.sent += 1;
        }
        return result;
      } finally {
        flushing.delete(lock);
      }
    },

    async clearAccount(accountId) {
      await serialized(prefixOf(accountId), async () => {
        await storage.removeItem(queueKey(accountId));
        await storage.removeItem(rejectedKey(accountId));
      });
    },
  };
}
