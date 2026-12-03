// TanStack Query (approach B, ADR-022): persist.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line.
// ---- shared below: keep identical in both copies ----
/**
 * The on-phone store for TanStack Query's cache: one AsyncStorage key
 * (`rq_cache_v1`) holding ONE account's persisted queries.
 *
 * Pure apart from the TanStack packages: storage and "who is signed in" are
 * injected, so tests pass an in-memory map and a fixed account.
 *
 * Per account (ADR-022): the stored blob's `buster` is the account id it was
 * written for. A save is stamped with the account signed in at that moment and
 * is skipped when nobody is signed in or the account changed before the write
 * lands; a restore under any other account (or signed out) deletes the blob and
 * restores nothing. Sign-out, account deletion and a forced sign-out also
 * delete it outright (client.ts, via clearOfflineCache).
 *
 * Per session too: `clearQueryCache` bumps a clear generation. A save is
 * stamped `account@generation` and is written only when both still match, so
 * a save queued before a sign-out cannot land after the same account signs
 * back in. A restore compares the account part only (the generation restarts
 * with every launch).
 *
 * What is stored: only queries the app's predicate allows (the pilot's care
 * sheets) and that hold data; errors are never written (an axios error carries
 * the request config, including the Authorization header). A query whose last
 * fetch failed offline is stored as the success it last was, with its own
 * `dataUpdatedAt`, so the bar's age stays true after a restart.
 */
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type { Query, QueryKey } from '@tanstack/react-query';
import type { PersistedClient, Persister } from '@tanstack/react-query-persist-client';

/** AsyncStorage key of the persisted TanStack Query cache. */
export const RQ_CACHE_KEY = 'rq_cache_v1';

/**
 * How long a persisted copy is kept: 7 days. Used for the restore `maxAge`,
 * the client's `gcTime` and the per-query age limit below. Older copies are
 * dropped rather than shown (see ADR-022 for why 7 days and not 24 h).
 */
export const RQ_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** At most this many persisted queries; the most recently loaded win. */
export const RQ_MAX_PERSISTED_QUERIES = 50;

/**
 * The `buster` the provider passes. The real per-account check happens inside
 * the persister (the account can change after the provider mounted, which a
 * fixed `buster` prop can't follow).
 */
export const RQ_PERSIST_BUSTER = 'per-account';

/** The subset of AsyncStorage used here (same method names). */
export interface QueryKVStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

let clearGeneration = 0;

/** Called by clearQueryCache before it empties the client: invalidates every save already queued. */
export function bumpClearGeneration(): void {
  clearGeneration += 1;
}

const stampFor = (account: string): string => `${account}@${clearGeneration}`;
const accountOfStamp = (stamp: string): string => {
  const at = stamp.lastIndexOf('@');
  return at === -1 ? stamp : stamp.slice(0, at);
};

export type AccountReader = () => Promise<string | null>;

/** `shouldDehydrateQuery` for a key predicate: allowed key AND has data. */
export function persistQueryFilter(isPersistedKey: (key: QueryKey) => boolean) {
  return (query: Pick<Query, 'queryKey' | 'state'>): boolean =>
    query.state.data !== undefined && isPersistedKey(query.queryKey);
}

type DehydratedQueries = PersistedClient['clientState']['queries'];

/**
 * What actually goes to storage: no errors, nothing older than `maxAgeMs`, at
 * most `maxQueries` (most recently loaded first), no in-flight promises and no
 * mutations (ADR-022: the outbox stays the only place a waiting write lives).
 */
export function prepareForStorage(
  client: PersistedClient,
  now: number,
  maxAgeMs: number = RQ_MAX_AGE_MS,
  maxQueries: number = RQ_MAX_PERSISTED_QUERIES,
): PersistedClient {
  const queries: DehydratedQueries = client.clientState.queries
    .filter((q) => q.state.data !== undefined && now - q.state.dataUpdatedAt <= maxAgeMs)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .slice(0, Math.max(0, maxQueries))
    .map((q) => {
      // Drop the in-flight promise; keep key, hash and meta.
      const { promise: _promise, ...rest } = q;
      return {
        ...rest,
        state: {
          ...q.state,
          status: 'success' as const,
          fetchStatus: 'idle' as const,
          error: null,
          errorUpdatedAt: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          isInvalidated: false,
        },
      };
    });
  return { ...client, clientState: { mutations: [], queries } };
}

/**
 * The persister for `PersistQueryClientProvider`. Wraps TanStack's
 * AsyncStorage persister with the per-account rule (file header).
 */
export function createAccountPersister(opts: {
  storage: QueryKVStorage;
  accountId: AccountReader;
  key?: string;
  throttleTime?: number;
  now?: () => number;
}): Persister {
  const key = opts.key ?? RQ_CACHE_KEY;
  const now = opts.now ?? Date.now;
  const inner = createAsyncStoragePersister({
    storage: opts.storage,
    key,
    throttleTime: opts.throttleTime,
    // Runs right before the write (saves are throttled): the account must
    // still be the one the save was stamped with, else nothing is written.
    serialize: async (client) => {
      const current = await opts.accountId();
      if (!current || client.buster !== stampFor(current)) throw new Error('account changed; not saved');
      return JSON.stringify(prepareForStorage(client, now()));
    },
  });
  return {
    async persistClient(client) {
      const current = await opts.accountId();
      if (!current) {
        await inner.removeClient();
        return;
      }
      await inner.persistClient({ ...client, buster: stampFor(current) });
    },
    async restoreClient() {
      const stored = await inner.restoreClient();
      if (!stored) return undefined;
      const current = await opts.accountId();
      if (!current || accountOfStamp(stored.buster) !== current) {
        await inner.removeClient();
        return undefined;
      }
      return { ...stored, buster: RQ_PERSIST_BUSTER };
    },
    removeClient: () => inner.removeClient(),
  };
}
