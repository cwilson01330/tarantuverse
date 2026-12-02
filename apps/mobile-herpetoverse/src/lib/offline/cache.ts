// Offline mode (Herpetoverse mobile): cache.ts. Two copies exist: apps/mobile and
// apps/mobile-herpetoverse, identical below the marker line; pinned by
// apps/api/tests/test_offline_libs_in_sync.py.
// ---- shared below: keep identical in both copies ----
/**
 * Per-account, per-app read cache with least-recently-used eviction and a
 * byte budget.
 *
 * Pure TypeScript over an injected `KVStorage` (AsyncStorage satisfies it
 * as-is; tests pass an in-memory fake). No AsyncStorage import here.
 *
 * Layout in storage, for one app + account:
 *   offline_cache_v1:{app}:{account}:index      JSON [[keyString, bytes], ...] (least recently used first)
 *   offline_cache_v1:{app}:{account}:e:{key}    JSON { data, at }
 * `account` is URI-encoded so one account's prefix can never contain another's.
 * The index is the only thing read to find an account's entries, so reads and
 * writes never scan the store. Recency is the list order (not a clock), so
 * eviction is deterministic.
 *
 * Budget (per account + app): an entry whose stored JSON is over
 * `maxEntryBytes` (default 512 KB, UTF-8) is not stored, and any older copy of
 * it is dropped (an older copy is not "what you last loaded"). After a write,
 * the least recently used entries are evicted while the total is over
 * `maxTotalBytes` (default 2 MB) or the count is over `maxEntries`.
 */

/** TanStack-style key, e.g. ['invert', id, 'feedings']. */
export type QueryKey = readonly (string | number)[];

export type CacheEntry = { data: unknown; at: number };

/** The subset of AsyncStorage the cache uses (same method names). */
export interface KVStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  /** Optional: only used by clearAccount as a safety net if an index is lost. */
  getAllKeys?: () => Promise<readonly string[]>;
  multiRemove?: (keys: string[]) => Promise<void>;
}

export type CacheApp = 'tv' | 'hv';

export type CacheOptions = {
  accountId: string;
  app: CacheApp;
  maxEntries: number;
  /** Largest single entry kept, in UTF-8 bytes of its stored JSON. */
  maxEntryBytes?: number;
  /** Total kept for this account + app, in UTF-8 bytes. */
  maxTotalBytes?: number;
};

export type CacheStore = {
  get(key: QueryKey): Promise<CacheEntry | null>;
  set(key: QueryKey, data: unknown, at: number): Promise<void>;
  clearAccount(accountId: string): Promise<void>;
};

export const DEFAULT_MAX_ENTRY_BYTES = 512 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

const ROOT = 'offline_cache_v1';

/** Stable string for a key. JSON keeps 1 and '1' apart. */
export function keyToString(key: QueryKey): string {
  return JSON.stringify(key);
}

/** UTF-8 byte length of a string (no TextEncoder needed). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4; // surrogate pair = one 4-byte character
      i++;
    } else n += 3;
  }
  return n;
}

function prefixFor(app: CacheApp, accountId: string): string {
  return `${ROOT}:${app}:${encodeURIComponent(accountId)}:`;
}

// One queue per index key, so two stores over the same storage (or two quick
// calls) can't interleave their read-modify-write of the index.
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

/** One index row: [key string, stored bytes]. */
type IndexRow = [string, number];

async function readIndex(storage: KVStorage, indexKey: string): Promise<IndexRow[]> {
  try {
    const raw = await storage.getItem(indexKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is IndexRow =>
        Array.isArray(r) && r.length === 2 && typeof r[0] === 'string' && typeof r[1] === 'number' && r[1] >= 0,
    );
  } catch {
    return [];
  }
}

export function createCacheStore(storage: KVStorage, opts: CacheOptions): CacheStore {
  const { app } = opts;
  const max = Math.max(1, Math.floor(opts.maxEntries));
  const maxEntryBytes = opts.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const prefix = prefixFor(app, opts.accountId);
  const indexKey = `${prefix}index`;
  const entryKey = (ks: string) => `${prefix}e:${ks}`;

  async function removeKeys(keys: string[]): Promise<void> {
    if (!keys.length) return;
    if (storage.multiRemove) {
      await storage.multiRemove(keys);
      return;
    }
    for (const k of keys) await storage.removeItem(k);
  }

  return {
    get(key) {
      const ks = keyToString(key);
      return serialized(indexKey, async () => {
        const raw = await storage.getItem(entryKey(ks));
        if (!raw) return null;
        let entry: CacheEntry;
        try {
          const parsed = JSON.parse(raw) as Partial<CacheEntry> | null;
          if (!parsed || typeof parsed.at !== 'number' || !('data' in parsed)) throw new Error('shape');
          entry = { data: parsed.data, at: parsed.at };
        } catch {
          // Unreadable copy: drop it rather than keep returning nothing.
          await storage.removeItem(entryKey(ks));
          const idx = await readIndex(storage, indexKey);
          if (idx.some(([k]) => k === ks)) {
            await storage.setItem(indexKey, JSON.stringify(idx.filter(([k]) => k !== ks)));
          }
          return null;
        }
        // A read makes it the most recently used. Skip the write when it
        // already is, so a screen re-reading the same copy costs nothing.
        const idx = await readIndex(storage, indexKey);
        const last = idx[idx.length - 1];
        if (!last || last[0] !== ks) {
          const row = idx.find(([k]) => k === ks) ?? [ks, utf8Length(raw)];
          await storage.setItem(indexKey, JSON.stringify([...idx.filter(([k]) => k !== ks), row]));
        }
        return entry;
      });
    },

    set(key, data, at) {
      const ks = keyToString(key);
      return serialized(indexKey, async () => {
        const value = JSON.stringify({ data, at });
        // Cheap first: a string longer than the limit is over it in bytes too.
        const size = value.length > maxEntryBytes ? maxEntryBytes + 1 : utf8Length(value);
        const idx = (await readIndex(storage, indexKey)).filter(([k]) => k !== ks);
        if (size > maxEntryBytes) {
          // Too big to keep. Drop an older copy too: it is not what was last loaded.
          await storage.removeItem(entryKey(ks));
          await storage.setItem(indexKey, JSON.stringify(idx));
          return;
        }
        await storage.setItem(entryKey(ks), value);
        idx.push([ks, size]);
        let total = idx.reduce((sum, [, b]) => sum + b, 0);
        const evicted: string[] = [];
        // Never evict the entry just written (it alone fits the budget).
        while (idx.length > 1 && (idx.length > max || total > maxTotalBytes)) {
          const [k, b] = idx.shift() as IndexRow;
          total -= b;
          evicted.push(k);
        }
        await storage.setItem(indexKey, JSON.stringify(idx));
        await removeKeys(evicted.map(entryKey));
      });
    },

    clearAccount(accountId) {
      const p = prefixFor(app, accountId);
      const idxKey = `${p}index`;
      return serialized(idxKey, async () => {
        const idx = await readIndex(storage, idxKey);
        const keys = new Set<string>([idxKey, ...idx.map(([ks]) => `${p}e:${ks}`)]);
        // Safety net: if the index was lost or damaged, sweep this one
        // account's prefix. Only on sign-out / deletion, never on reads.
        if (storage.getAllKeys) {
          try {
            for (const k of await storage.getAllKeys()) if (k.startsWith(p)) keys.add(k);
          } catch {
            /* the index-driven removal above still happens */
          }
        }
        await removeKeys([...keys]);
      });
    },
  };
}
