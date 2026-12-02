import { isOfflineError, retryClass } from '../detect';
import { formatCacheAge, offlineBarText, NOT_AVAILABLE_OFFLINE } from '../copy';
import { createCacheStore, type KVStorage, type QueryKey } from '../cache';
import { keyForRequest } from '../routes';
import type AsyncStorageType from '@react-native-async-storage/async-storage';

// Type-level proof that AsyncStorage can be passed straight in (erased at runtime).
export const asKV = (s: typeof AsyncStorageType): KVStorage => s;

const axiosErr = (extra: Record<string, unknown>) => ({ isAxiosError: true, message: 'x', ...extra });
const httpErr = (status: number) => axiosErr({ response: { status, data: {} } });

describe('isOfflineError', () => {
  test('axios error with no response is offline', () => {
    expect(isOfflineError(axiosErr({ message: 'Network Error', code: 'ERR_NETWORK' }))).toBe(true);
    expect(isOfflineError(axiosErr({ response: undefined }))).toBe(true);
  });
  test('timeouts are offline', () => {
    expect(isOfflineError(axiosErr({ code: 'ECONNABORTED' }))).toBe(true);
    expect(isOfflineError({ code: 'ETIMEDOUT' })).toBe(true);
  });
  test('502, 503, 504 are offline', () => {
    for (const s of [502, 503, 504]) expect(isOfflineError(httpErr(s))).toBe(true);
  });
  test('the admin simulate-offline flag is offline', () => {
    expect(isOfflineError({ offlineSimulated: true })).toBe(true);
  });
  test('401 is never offline', () => {
    expect(isOfflineError(httpErr(401))).toBe(false);
  });
  test('other statuses and plain errors are not offline', () => {
    for (const s of [400, 403, 404, 409, 422, 500]) expect(isOfflineError(httpErr(s))).toBe(false);
    expect(isOfflineError(new TypeError('boom'))).toBe(false);
    expect(isOfflineError(axiosErr({ code: 'ERR_CANCELED' }))).toBe(false);
    expect(isOfflineError(null)).toBe(false);
    expect(isOfflineError('nope')).toBe(false);
  });
});

describe('retryClass', () => {
  test('no response, timeout, 408, 429, 502, 503, 504 retry', () => {
    expect(retryClass(axiosErr({ code: 'ERR_NETWORK' }))).toBe('retry');
    expect(retryClass(axiosErr({ code: 'ECONNABORTED' }))).toBe('retry');
    for (const s of [408, 429, 502, 503, 504]) expect(retryClass(httpErr(s))).toBe('retry');
    expect(retryClass({ offlineSimulated: true })).toBe('retry');
  });
  test('401 holds', () => {
    expect(retryClass(httpErr(401))).toBe('hold');
  });
  test('any other status rejects', () => {
    for (const s of [400, 403, 404, 409, 422, 500, 501]) expect(retryClass(httpErr(s))).toBe('reject');
    expect(retryClass(new Error('bug'))).toBe('reject');
  });
});

describe('formatCacheAge', () => {
  test('under a minute is just now', () => {
    expect(formatCacheAge(0)).toBe('just now');
    expect(formatCacheAge(59_000)).toBe('just now');
  });
  test('minutes', () => {
    expect(formatCacheAge(61_000)).toBe('1 min ago');
    expect(formatCacheAge(59 * 60_000)).toBe('59 min ago');
  });
  test('hours', () => {
    expect(formatCacheAge(60 * 60_000)).toBe('1 h ago');
    expect(formatCacheAge(2 * 3_600_000)).toBe('2 h ago');
    expect(formatCacheAge(23 * 3_600_000 + 59 * 60_000)).toBe('23 h ago');
  });
  test('days, singular for one', () => {
    expect(formatCacheAge(24 * 3_600_000)).toBe('1 day ago');
    expect(formatCacheAge(3 * 24 * 3_600_000)).toBe('3 days ago');
  });
  test('negative or broken ages read as just now', () => {
    expect(formatCacheAge(-5000)).toBe('just now');
    expect(formatCacheAge(Number.NaN)).toBe('just now');
  });
  test('bar and unavailable copy are exact', () => {
    expect(offlineBarText(2 * 3_600_000)).toBe('Offline · showing what you last loaded 2 h ago');
    expect(NOT_AVAILABLE_OFFLINE).toBe('Not available offline');
  });
});

function fakeStorage(withSweep = true) {
  const m = new Map<string, string>();
  const s: KVStorage = {
    getItem: async (k) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: async (k, v) => { m.set(k, v); },
    removeItem: async (k) => { m.delete(k); },
    ...(withSweep ? { getAllKeys: async () => [...m.keys()] } : {}),
  };
  return { s, m };
}
const opts = (accountId: string, app: 'tv' | 'hv' = 'tv', maxEntries = 50) => ({ accountId, app, maxEntries });

describe('cache store', () => {
  test('set then get returns the data and time', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a'));
    await c.set(['invert', 'i1'], { name: 'Rosie' }, 1234);
    expect(await c.get(['invert', 'i1'])).toEqual({ data: { name: 'Rosie' }, at: 1234 });
    expect(await c.get(['invert', 'other'])).toBeNull();
  });
  test('1 and "1" are different keys', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a'));
    await c.set(['x', 1], 'num', 1);
    expect(await c.get(['x', '1'])).toBeNull();
  });
  test('cache is per account', async () => {
    const { s } = fakeStorage();
    const a = createCacheStore(s, opts('A'));
    const b = createCacheStore(s, opts('B'));
    await a.set(['inverts', 'list'], [1], 1);
    expect(await b.get(['inverts', 'list'])).toBeNull();
    expect(await a.get(['inverts', 'list'])).not.toBeNull();
  });
  test('cache is per app', async () => {
    const { s } = fakeStorage();
    const tv = createCacheStore(s, opts('A', 'tv'));
    const hv = createCacheStore(s, opts('A', 'hv'));
    await tv.set(['k'], 1, 1);
    expect(await hv.get(['k'])).toBeNull();
  });
  test('account ids that start alike never share entries', async () => {
    const { s } = fakeStorage();
    const a = createCacheStore(s, opts('a'));
    const ab = createCacheStore(s, opts('a:b'));
    await a.set(['k'], 1, 1);
    await ab.set(['k'], 2, 1);
    await a.clearAccount('a');
    expect(await ab.get(['k'])).toEqual({ data: 2, at: 1 });
  });
  test('evicts the least recently used past maxEntries', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a', 'tv', 3));
    await c.set(['a'], 1, 1);
    await c.set(['b'], 2, 2);
    await c.set(['c'], 3, 3);
    await c.get(['a']); // a is now newest, b is oldest
    await c.set(['d'], 4, 4);
    expect(await c.get(['b'])).toBeNull();
    expect(await c.get(['a'])).not.toBeNull();
    expect(await c.get(['c'])).not.toBeNull();
    expect(await c.get(['d'])).not.toBeNull();
  });
  test('rewriting a key does not evict anything', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a', 'tv', 2));
    await c.set(['a'], 1, 1);
    await c.set(['b'], 2, 2);
    await c.set(['a'], 11, 3);
    expect(await c.get(['b'])).not.toBeNull();
    expect((await c.get(['a']))?.data).toBe(11);
  });
  test('eviction removes the evicted entry from storage', async () => {
    const { s, m } = fakeStorage();
    const c = createCacheStore(s, opts('a', 'tv', 1));
    await c.set(['a'], 1, 1);
    await c.set(['b'], 2, 2);
    expect([...m.keys()].filter((k) => k.includes(':e:'))).toHaveLength(1);
  });
  test('clearAccount removes that account for that app and nothing else', async () => {
    const { s, m } = fakeStorage();
    const a = createCacheStore(s, opts('A'));
    const b = createCacheStore(s, opts('B'));
    const aHv = createCacheStore(s, opts('A', 'hv'));
    await a.set(['k1'], 1, 1);
    await a.set(['k2'], 2, 1);
    await b.set(['k1'], 3, 1);
    await aHv.set(['k1'], 4, 1);
    m.set('unrelated', 'keep me');
    await a.clearAccount('A');
    expect(await a.get(['k1'])).toBeNull();
    expect(await a.get(['k2'])).toBeNull();
    expect(await b.get(['k1'])).toEqual({ data: 3, at: 1 });
    expect(await aHv.get(['k1'])).toEqual({ data: 4, at: 1 });
    expect(m.get('unrelated')).toBe('keep me');
    expect([...m.keys()].filter((k) => k.startsWith('offline_cache_v1:tv:A:'))).toEqual([]);
  });
  test('clearAccount can clear another account than the store was made for', async () => {
    const { s } = fakeStorage();
    const a = createCacheStore(s, opts('A'));
    const b = createCacheStore(s, opts('B'));
    await b.set(['k'], 1, 1);
    await a.clearAccount('B');
    expect(await b.get(['k'])).toBeNull();
  });
  test('clearAccount still clears when the index was lost (storage can list keys)', async () => {
    const { s, m } = fakeStorage();
    const a = createCacheStore(s, opts('A'));
    await a.set(['k'], 1, 1);
    for (const k of [...m.keys()]) if (k.endsWith(':index')) m.delete(k);
    await a.clearAccount('A');
    expect(await a.get(['k'])).toBeNull();
  });
  test('clearAccount works on storage without getAllKeys', async () => {
    const { s } = fakeStorage(false);
    const a = createCacheStore(s, opts('A'));
    await a.set(['k'], 1, 1);
    await a.clearAccount('A');
    expect(await a.get(['k'])).toBeNull();
  });
  test('a damaged entry reads as missing', async () => {
    const { s, m } = fakeStorage();
    const c = createCacheStore(s, opts('a'));
    await c.set(['k'], 1, 1);
    for (const k of [...m.keys()]) if (k.includes(':e:')) m.set(k, '{not json');
    expect(await c.get(['k'])).toBeNull();
  });
  test('an entry over the per-entry byte limit is not stored', async () => {
    const { s, m } = fakeStorage();
    const c = createCacheStore(s, { ...opts('a'), maxEntryBytes: 100 });
    await c.set(['big'], 'x'.repeat(200), 1);
    expect(await c.get(['big'])).toBeNull();
    expect([...m.keys()].filter((k) => k.includes(':e:'))).toEqual([]);
  });
  test('a too-big rewrite drops the older copy of that key', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, { ...opts('a'), maxEntryBytes: 100 });
    await c.set(['k'], 'small', 1);
    await c.set(['k'], 'x'.repeat(200), 2);
    expect(await c.get(['k'])).toBeNull();
  });
  test('the default per-entry limit is 512 KB (UTF-8 bytes)', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a'));
    await c.set(['fits'], 'x'.repeat(500 * 1024), 1);
    expect(await c.get(['fits'])).not.toBeNull();
    await c.set(['ascii'], 'x'.repeat(513 * 1024), 1);
    expect(await c.get(['ascii'])).toBeNull();
    // 200k three-byte characters = 600 KB although the string is 200k long.
    await c.set(['wide'], '€'.repeat(200 * 1024), 1);
    expect(await c.get(['wide'])).toBeNull();
  });
  test('evicts the least recently used while the account total is over the byte budget', async () => {
    const { s } = fakeStorage();
    // Each entry below is ~60 bytes of JSON; a 150-byte budget holds two.
    const c = createCacheStore(s, { ...opts('a', 'tv', 300), maxTotalBytes: 150 });
    const v = 'y'.repeat(40);
    await c.set(['a'], v, 1);
    await c.set(['b'], v, 2);
    await c.get(['a']); // b is now the least recently used
    await c.set(['c'], v, 3);
    expect(await c.get(['b'])).toBeNull();
    expect(await c.get(['a'])).not.toBeNull();
    expect(await c.get(['c'])).not.toBeNull();
  });
  test('the byte budget is per account and per app', async () => {
    const { s } = fakeStorage();
    const small = { maxTotalBytes: 150 };
    const a = createCacheStore(s, { ...opts('A'), ...small });
    const b = createCacheStore(s, { ...opts('B'), ...small });
    const aHv = createCacheStore(s, { ...opts('A', 'hv'), ...small });
    const v = 'y'.repeat(40);
    await a.set(['1'], v, 1);
    await a.set(['2'], v, 1);
    await b.set(['1'], v, 1);
    await b.set(['2'], v, 1);
    await aHv.set(['1'], v, 1);
    await aHv.set(['2'], v, 1);
    for (const store of [a, b, aHv]) {
      expect(await store.get(['1'])).not.toBeNull();
      expect(await store.get(['2'])).not.toBeNull();
    }
  });
  test('sizes are tracked in the index, so the budget survives a new store object', async () => {
    const { s } = fakeStorage();
    const mk = () => createCacheStore(s, { ...opts('a'), maxTotalBytes: 150 });
    const v = 'y'.repeat(40);
    await mk().set(['a'], v, 1);
    await mk().set(['b'], v, 2);
    await mk().set(['c'], v, 3);
    expect(await mk().get(['a'])).toBeNull();
    expect(await mk().get(['b'])).not.toBeNull();
  });
  test('parallel sets keep every entry and the index consistent', async () => {
    const { s } = fakeStorage();
    const c = createCacheStore(s, opts('a', 'tv', 10));
    await Promise.all([1, 2, 3, 4, 5].map((n) => c.set(['k', n], n, n)));
    for (const n of [1, 2, 3, 4, 5]) expect((await c.get(['k', n]))?.data).toBe(n);
  });
});

describe('keyForRequest basics (every app)', () => {
  const ID = '3f2b8c1e-1111-4222-8333-444455556666';
  const BASE = 'https://api.example/api/v1';
  test('non-GET is never cached', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
      expect(keyForRequest(m, APP_PATH_WITH_ID(ID))).toBeNull();
    }
  });
  test('GET is matched case-insensitively', () => {
    expect(keyForRequest('get', APP_PATH_WITH_ID(ID))).not.toBeNull();
    expect(keyForRequest('GET', APP_PATH_WITH_ID(ID))).not.toBeNull();
  });
  test('not allow-listed routes return null', () => {
    for (const u of ['/auth/me', '/notifications/', '/messages/direct/unread-count', '/forums/threads', '/whats-new/', '/nope']) {
      expect(keyForRequest('GET', u)).toBeNull();
    }
  });
  test('base url, /api/v1 prefix, query string and trailing slash all normalise to the same key', () => {
    const p = APP_PATH_WITH_ID(ID);
    const want = keyForRequest('GET', p);
    expect(want).not.toBeNull();
    expect(keyForRequest('GET', `${BASE}${p}`, undefined, BASE)).toEqual(want);
    expect(keyForRequest('GET', `${BASE.toUpperCase().replace('/API/V1', '/api/v1')}${p}`, undefined, BASE)).toEqual(want);
    expect(keyForRequest('GET', p, undefined, BASE)).toEqual(want);
    expect(keyForRequest('GET', `/api/v1${p}`)).toEqual(want);
    expect(keyForRequest('GET', `${p}/`)).toEqual(want);
    expect(keyForRequest('GET', p.replace(/^\//, ''))).toEqual(want);
  });
  test('only requests to the API base are keyed', () => {
    const p = APP_PATH_WITH_ID(ID);
    expect(keyForRequest('GET', `https://elsewhere.example/api/v1${p}`, undefined, BASE)).toBeNull();
    expect(keyForRequest('GET', `//elsewhere.example/api/v1${p}`, undefined, BASE)).toBeNull();
    expect(keyForRequest('GET', `https://api.example:8443/api/v1${p}`, undefined, BASE)).toBeNull();
    expect(keyForRequest('GET', `http://api.example/api/v1${p}`, undefined, BASE)).toBeNull();
    expect(keyForRequest('GET', `https://api.example/api/v10${p}`, undefined, BASE)).toBeNull();
    // No base given: an absolute URL can't be checked, so it is never keyed.
    expect(keyForRequest('GET', `${BASE}${p}`)).toBeNull();
  });
  test('a param nobody declared keeps the request out of the cache', () => {
    expect(keyForRequest('GET', APP_PATH_WITH_ID(ID), { surprise: 1 })).toBeNull();
  });
  test('names that look like routes are not ids', () => {
    for (const u of NOT_IDS) expect(keyForRequest('GET', u)).toBeNull();
  });
});

const APP_PATH_WITH_ID = (id: string) => `/inverts/${id}`;
const NOT_IDS = ['/inverts/bulk-feedings', '/invert-species/search', '/invert-species/match', '/species/search'];

describe('keyForRequest allow-list (Tarantuverse)', () => {
  const ID = '3f2b8c1e-1111-4222-8333-444455556666';
  const k = (u: string, p?: object) => keyForRequest('GET', u, p);

  test('collection, home and feeding lists', () => {
    expect(k('/inverts/')).toEqual(['inverts', 'list']);
    expect(k('/inverts/', { collection: 'owner1' })).toEqual(['inverts', 'list', 'collection', 'owner1']);
    expect(k('/inverts/feeding-status', { tz_offset_minutes: 300 })).toEqual(['inverts', 'feeding-status']);
    expect(k('/inverts/feeding-status?tz_offset_minutes=300')).toEqual(['inverts', 'feeding-status']);
    expect(k('/inverts/locations')).toEqual(['inverts', 'locations']);
    expect(k('/inverts/locations', { collection: 'o' })).toEqual(['inverts', 'locations', 'collection', 'o']);
    expect(k('/premolt/dashboard')).toEqual(['premolt', 'dashboard']);
    expect(k('/analytics/collection', { tz_offset_minutes: -60 })).toEqual(['analytics', 'collection']);
    expect(k('/enclosures/', { tz_offset_minutes: 0 })).toEqual(['enclosures', 'list']);
    expect(k('/feeder-colonies/')).toEqual(['feeder-colonies', 'list']);
  });
  test('inverts list filtered by taxon or another status is not cached (other screens)', () => {
    expect(k('/inverts/?taxon=scorpion')).toBeNull();
    expect(k('/inverts/?status=transferred')).toBeNull();
    expect(k('/inverts/?status=active')).toBeNull();
  });
  test("Collection's Died filter is cached apart from the working list", () => {
    expect(k('/inverts/?status=deceased')).toEqual(['inverts', 'list', 'deceased']);
    expect(k('/inverts/', { status: 'deceased', collection: 'o' })).toEqual(['inverts', 'list', 'deceased', 'collection', 'o']);
  });
  test('colonies lists tell their variants apart', () => {
    expect(k('/colonies/', { include_inactive: false })).toEqual(['colonies', 'list']);
    expect(k('/colonies/', { include_inactive: true })).toEqual(['colonies', 'list', 'with-archived']);
    expect(k('/colonies/', { status: 'past', include_inactive: true })).toEqual(['colonies', 'list', 'past']);
    expect(k('/colonies/', { include_inactive: false, collection: 'o' })).toEqual(['colonies', 'list', 'collection', 'o']);
  });
  test('animal detail and its logs', () => {
    expect(k(`/inverts/${ID}`)).toEqual(['invert', ID]);
    for (const sub of ['feedings', 'molts', 'substrate-changes', 'photos', 'growth', 'pairings', 'events', 'care-logs', 'egg-sacs', 'post-molt-pause']) {
      expect(k(`/inverts/${ID}/${sub}`)).toEqual(['invert', ID, sub]);
    }
    expect(k(`/inverts/${ID}/feeding-stats`, { tz_offset_minutes: 240 })).toEqual(['invert', ID, 'feeding-stats']);
    expect(k(`/premolt/inverts/${ID}`)).toEqual(['invert', ID, 'premolt']);
  });
  test('care sheets and species', () => {
    expect(k(`/invert-species/${ID}`)).toEqual(['invert-species', ID]);
    expect(k(`/invert-species/${ID}/keeper-signals`)).toEqual(['invert-species', ID, 'keeper-signals']);
    expect(k(`/species/${ID}`)).toEqual(['species', ID]);
    expect(keyForRequest('GET', `https://x.example/api/v1/species/${ID}`, undefined, 'https://x.example/api/v1')).toEqual(['species', ID]);
    expect(keyForRequest('GET', `https://x.example/api/v1/species/${ID}`, undefined, 'https://y.example/api/v1')).toBeNull();
  });
  test('role and plan reads', () => {
    expect(k('/collection-members/shared-with-me')).toEqual(['collection-members', 'shared-with-me']);
    expect(k('/promo-codes/me/limits')).toEqual(['plan', 'limits']);
  });
  test('money stays out', () => {
    expect(k('/expenses/animal-cost', { invert_id: ID })).toBeNull();
  });
  test('keys are readable by TanStack (strings and numbers only)', () => {
    const key = k(`/inverts/${ID}/feedings`) as QueryKey;
    expect(key.every((p) => typeof p === 'string' || typeof p === 'number')).toBe(true);
  });
});
