/**
 * Offline read cache wired into apiClient (src/services/api.ts).
 *
 * The real axios instance and interceptors run; only the transport (a custom
 * adapter) and AsyncStorage (an in-memory map) are fake. Review focus 1: a
 * keeper with a connection must get exactly today's behaviour, so the first
 * test is the one to keep.
 */
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

// babel-preset-expo turns process.env.EXPO_PUBLIC_* into this ESM module, which
// jest doesn't transform. Same values, plain CommonJS.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const mockStore = new Map<string, string>();
const mockFail = { get: false, set: false };
jest.mock('@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: jest.fn(async (k: string) => {
      if (mockFail.get && k.startsWith('offline_cache_v1')) throw new Error('disk read failed');
      return mockStore.has(k) ? (mockStore.get(k) as string) : null;
    }),
    setItem: jest.fn(async (k: string, v: string) => {
      if (mockFail.set && k.startsWith('offline_cache_v1')) throw new Error('disk full');
      mockStore.set(k, v);
    }),
    removeItem: jest.fn(async (k: string) => {
      mockStore.delete(k);
    }),
    getAllKeys: jest.fn(async () => [...mockStore.keys()]),
    multiRemove: jest.fn(async (keys: string[]) => {
      for (const k of keys) mockStore.delete(k);
    }),
  };
  return { __esModule: true, default: api, ...api };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  apiClient,
  API_BASE,
  authEvents,
  AUTH_EXPIRED_EVENT,
  clearOfflineCache,
  isSimulatingOffline,
  OFFLINE_SIMULATE_KEY,
  setSimulateOffline,
} from '../../services/api';
import { cacheAtOf, keepCacheTag, markCached, oldestCacheAt, tagFromCache } from '../offline/state';
import { isOfflineError } from '../offline/detect';

const ID = '3f2b8c1e-1111-4222-8333-444455556666';
const USER_A = { id: 'user-a', username: 'a', is_admin: true };
const USER_B = { id: 'user-b', username: 'b' };

type Reply = { status: number; data: unknown } | 'network' | 'timeout';
/** A list answers its calls in order; its last reply then repeats. */
let replies: Record<string, Reply | Reply[]> = {};
const seen: string[] = [];
const seenTimeouts: number[] = [];

/** The transport: answers by path (below the base), records every call. */
const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(API_BASE, '').split('?')[0];
  seen.push(path);
  seenTimeouts.push(config.timeout as number);
  const q = replies[path];
  const r = (Array.isArray(q) ? (q.length > 1 ? q.shift() : q[0]) : q) ?? { status: 404, data: { detail: 'Not Found' } };
  if (r === 'network') throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config);
  if (r === 'timeout') throw new AxiosError('timeout of 30000ms exceeded', AxiosError.ECONNABORTED, config);
  const response = { data: r.data, status: r.status, statusText: String(r.status), headers: {}, config };
  if (r.status >= 200 && r.status < 300) return response;
  throw new AxiosError(`Request failed with status code ${r.status}`, AxiosError.ERR_BAD_RESPONSE, config, null, response);
};

/** Let fire-and-forget cache writes finish. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

const signIn = (user: object | null, token = 'tok') => {
  if (user) {
    mockStore.set('hv_user', JSON.stringify(user));
    mockStore.set('hv_token', token);
  } else {
    mockStore.delete('hv_user');
    mockStore.delete('hv_token');
  }
};

const entryReads = () =>
  (AsyncStorage.getItem as jest.Mock).mock.calls.map((c) => String(c[0])).filter((k) => k.includes(':e:'));

beforeAll(() => {
  apiClient.defaults.adapter = adapter;
});

beforeEach(async () => {
  mockStore.clear();
  mockFail.get = false;
  mockFail.set = false;
  replies = {};
  seen.length = 0;
  seenTimeouts.length = 0;
  await setSimulateOffline(false);
  jest.clearAllMocks();
  signIn(USER_A);
});

describe('online', () => {
  test('online GET never reads the cache', async () => {
    replies['/animals/'] = { status: 200, data: [{ id: 'old' }] };
    await apiClient.get('/animals/');
    await settle();
    replies['/animals/'] = { status: 200, data: [{ id: 'fresh' }] };
    jest.clearAllMocks();

    const res = await apiClient.get('/animals/');
    await settle();

    expect(res.data).toEqual([{ id: 'fresh' }]);
    expect(res.status).toBe(200);
    expect((res as any).fromCache).toBeUndefined();
    expect(cacheAtOf(res)).toBeNull();
    expect(cacheAtOf(res.data)).toBeNull();
    expect(entryReads()).toEqual([]);
  });

  test('online errors are untouched (a 404 rejects exactly as before)', async () => {
    await expect(apiClient.get(`/animals/${ID}`)).rejects.toMatchObject({ response: { status: 404 } });
  });

  test('a cache write that fails never breaks the request', async () => {
    mockFail.set = true;
    replies['/animals/'] = { status: 200, data: [1, 2] };
    const res = await apiClient.get('/animals/');
    await settle();
    expect(res.data).toEqual([1, 2]);
  });
});

describe('offline', () => {
  test('offline allow-listed GET resolves from cache with fromCache.at', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    replies[`/animals/${ID}`] = { status: 200, data: { id: ID, name: 'Rosie' } };
    await apiClient.get(`/animals/${ID}`);
    await settle();
    now.mockReturnValue(1_700_000_600_000);

    replies[`/animals/${ID}`] = 'network';
    const res = await apiClient.get(`/animals/${ID}`);
    now.mockRestore();

    expect(res.data).toEqual({ id: ID, name: 'Rosie' });
    expect(res.status).toBe(200);
    expect((res as any).fromCache).toEqual({ at: 1_700_000_000_000 });
    // Helpers that return `data` keep the signal too.
    expect(cacheAtOf(res)).toBe(1_700_000_000_000);
    expect(cacheAtOf(res.data)).toBe(1_700_000_000_000);
  });

  test('a timeout and a 502/503/504 count as offline', async () => {
    replies['/animals/limits'] = { status: 200, data: { current_count: 1 } };
    await apiClient.get('/animals/limits');
    await settle();
    for (const r of ['timeout', { status: 502, data: '' }, { status: 503, data: '' }, { status: 504, data: '' }] as Reply[]) {
      replies['/animals/limits'] = r;
      const res = await apiClient.get('/animals/limits');
      expect(cacheAtOf(res)).not.toBeNull();
    }
  });

  test('params dropped by the route table still find the copy (tz offset)', async () => {
    replies['/animals/feeding-status'] = { status: 200, data: [{ id: 'x' }] };
    await apiClient.get('/animals/feeding-status', { params: { tz_offset_minutes: 300 } });
    await settle();
    replies['/animals/feeding-status'] = 'network';
    const res = await apiClient.get('/animals/feeding-status?tz_offset_minutes=240');
    expect(res.data).toEqual([{ id: 'x' }]);
  });

  test('offline non-allow-listed GET still rejects', async () => {
    replies['/notifications/'] = { status: 200, data: [] };
    await apiClient.get('/notifications/');
    await settle();
    replies['/notifications/'] = 'network';
    const err = await apiClient.get('/notifications/').catch((e) => e);
    expect(isOfflineError(err)).toBe(true);
    expect(err.response).toBeUndefined();
  });

  test('offline allow-listed GET with nothing cached rejects with the offline error', async () => {
    replies[`/animals/${ID}`] = 'network';
    const err = await apiClient.get(`/animals/${ID}`).catch((e) => e);
    expect(isOfflineError(err)).toBe(true);
  });

  test('401 is not served from cache', async () => {
    const expired = jest.fn();
    authEvents.on(AUTH_EXPIRED_EVENT, expired);
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    replies['/animals/'] = { status: 401, data: { detail: 'expired' } };
    await expect(apiClient.get('/animals/')).rejects.toMatchObject({ response: { status: 401 } });
    expect(expired).toHaveBeenCalledTimes(1);
    expect(mockStore.has('hv_token')).toBe(false);
    authEvents.off(AUTH_EXPIRED_EVENT, expired);
  });

  test("a 401 forced sign-out clears this account's cache", async () => {
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    // another account's copies must survive
    mockStore.set('offline_cache_v1:hv:user-b:index', JSON.stringify([]));
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1:hv:user-a:'))).toBe(true);

    replies['/animals/'] = { status: 401, data: { detail: 'expired' } };
    await expect(apiClient.get('/animals/')).rejects.toMatchObject({ response: { status: 401 } });
    await settle();

    expect(mockStore.has('hv_user')).toBe(false);
    expect([...mockStore.keys()].filter((k) => k.startsWith('offline_cache_v1'))).toEqual([
      'offline_cache_v1:hv:user-b:index',
    ]);
  });

  test('a 401 whose cache clear fails still rejects the same way', async () => {
    replies['/animals/'] = { status: 401, data: { detail: 'expired' } };
    (AsyncStorage.getAllKeys as jest.Mock).mockRejectedValueOnce(new Error('disk'));
    await expect(apiClient.get('/animals/')).rejects.toMatchObject({ response: { status: 401 } });
    await settle();
  });

  test('a 500 is a server error, not offline: it is not served from cache', async () => {
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    replies['/animals/'] = { status: 500, data: { detail: 'boom' } };
    await expect(apiClient.get('/animals/')).rejects.toMatchObject({ response: { status: 500 } });
  });

  test('a cache read that fails rejects with the original offline error', async () => {
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    mockFail.get = true;
    replies['/animals/'] = 'network';
    const err = await apiClient.get('/animals/').catch((e) => e);
    expect(isOfflineError(err)).toBe(true);
    expect(err.message).toBe('Network Error');
  });

  test('a full URL to another host is never cached or served', async () => {
    const other = `https://elsewhere.example/api/v1/animals/${ID}`;
    replies[other] = { status: 200, data: { id: ID } };
    await apiClient.get(other);
    await settle();
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1'))).toBe(false);
  });
});

// Fix for "the app says I'm offline although everything else is working"
// (outputs/sdd/offline/false-offline-investigation.md): iOS drops sockets on
// lock / resume / a network change, which reaches JS as ERR_NETWORK with no
// response while the server is fine. One retry before the cache answers.
describe('a connection the phone dropped (ERR_NETWORK, no response)', () => {
  const count = (path: string) => seen.filter((p) => p === path).length;

  test('a dropped GET is retried once and returns live data (no fromCache)', async () => {
    replies['/animals/'] = { status: 200, data: ['old'] };
    await apiClient.get('/animals/');
    await settle();
    seen.length = 0;

    replies['/animals/'] = ['network', { status: 200, data: ['fresh'] }];
    const started = Date.now();
    const res = await apiClient.get('/animals/');
    const waited = Date.now() - started;
    await settle();

    expect(res.data).toEqual(['fresh']);
    expect(res.status).toBe(200);
    expect((res as any).fromCache).toBeUndefined();
    expect(cacheAtOf(res)).toBeNull();
    expect(cacheAtOf(res.data)).toBeNull();
    expect(count('/animals/')).toBe(2);
    expect(waited).toBeGreaterThanOrEqual(250); // about 300 ms before the retry
    // Stored as usual: the next offline read gets the fresh copy.
    replies['/animals/'] = 'network';
    expect((await apiClient.get('/animals/')).data).toEqual(['fresh']);
  });

  test('a dropped GET whose retry also fails is served from cache', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    replies[`/animals/${ID}`] = { status: 200, data: { id: ID } };
    await apiClient.get(`/animals/${ID}`);
    await settle();
    now.mockRestore();
    seen.length = 0;

    replies[`/animals/${ID}`] = 'network';
    const res = await apiClient.get(`/animals/${ID}`);

    expect(res.data).toEqual({ id: ID });
    expect((res as any).fromCache).toEqual({ at: 1_700_000_000_000 });
    expect(count(`/animals/${ID}`)).toBe(2); // once, then the retry; never a loop
  });

  test('a dropped GET with no copy is retried once, then rejects with the offline error', async () => {
    replies[`/animals/${ID}`] = 'network';
    const err = await apiClient.get(`/animals/${ID}`).catch((e) => e);
    expect(isOfflineError(err)).toBe(true);
    expect(count(`/animals/${ID}`)).toBe(2);
  });

  test('a timeout is not retried', async () => {
    replies['/animals/limits'] = { status: 200, data: { current_count: 1 } };
    await apiClient.get('/animals/limits');
    await settle();
    seen.length = 0;
    replies['/animals/limits'] = ['timeout', { status: 200, data: { current_count: 2 } }];
    const res = await apiClient.get('/animals/limits');
    expect(cacheAtOf(res)).not.toBeNull();
    expect(count('/animals/limits')).toBe(1);
  });

  test('a POST is not retried (an allow-listed path, forced non-GET)', async () => {
    replies['/animals/'] = ['network', { status: 201, data: { id: 'x' } }];
    const err = await apiClient.request({ url: '/animals/', method: 'post', data: {} }).catch((e) => e);
    expect(isOfflineError(err)).toBe(true);
    expect(count('/animals/')).toBe(1);
  });

  test('a cancelled request (ERR_CANCELED) is never retried', async () => {
    replies['/animals/'] = { status: 200, data: ['old'] };
    await apiClient.get('/animals/');
    await settle();
    seen.length = 0;
    const cancelling: AxiosAdapter = async (config) => {
      seen.push('/animals/');
      throw new AxiosError('canceled', AxiosError.ERR_CANCELED, config);
    };
    const err = await apiClient.get('/animals/', { adapter: cancelling }).catch((e) => e);
    expect(err.code).toBe('ERR_CANCELED');
    expect(count('/animals/')).toBe(1);
  });

  test('the retry has its own 10 s timeout, not the 30 s one', async () => {
    replies['/animals/'] = ['network', { status: 200, data: ['fresh'] }];
    await apiClient.get('/animals/');
    expect(seenTimeouts).toEqual([30000, 10000]);
  });

  test('no retry under another account: a sign-out or switch during the wait rejects with the original error', async () => {
    replies['/animals/'] = { status: 200, data: ['a-copy'] };
    await apiClient.get('/animals/');
    await settle();
    seen.length = 0;
    replies['/animals/'] = ['network', { status: 200, data: ['b-data'] }];
    const pending = apiClient.get('/animals/').catch((e) => e);
    await new Promise<void>((r) => setTimeout(r, 100)); // inside the 300 ms wait
    signIn(USER_B);
    const err = await pending;
    expect(isOfflineError(err)).toBe(true);
    expect(err.code).toBe('ERR_NETWORK');
    expect(count('/animals/')).toBe(1);
    await settle();
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1') && k.includes('user-b'))).toBe(false);
  });

  test('no retry after a sign-out during the wait', async () => {
    replies['/animals/'] = { status: 200, data: ['a-copy'] };
    await apiClient.get('/animals/');
    await settle();
    seen.length = 0;
    replies['/animals/'] = ['network', { status: 200, data: ['fresh'] }];
    const pending = apiClient.get('/animals/').catch((e) => e);
    await new Promise<void>((r) => setTimeout(r, 100));
    signIn(null);
    const err = await pending;
    expect(isOfflineError(err)).toBe(true);
    expect(count('/animals/')).toBe(1);
  });

  test('a 5xx or a 401 is not retried', async () => {
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    for (const status of [500, 502, 503, 504, 401]) {
      seen.length = 0;
      signIn(USER_A);
      replies['/animals/'] = [{ status, data: '' }, { status: 200, data: ['fresh'] }];
      await apiClient.get('/animals/').catch(() => null);
      expect(count('/animals/')).toBe(1);
    }
  });

  test('a non-allow-listed GET is not retried', async () => {
    replies['/notifications/'] = ['network', { status: 200, data: [] }];
    await expect(apiClient.get('/notifications/')).rejects.toBeTruthy();
    expect(count('/notifications/')).toBe(1);
  });

  test('simulated offline is not retried', async () => {
    await setSimulateOffline(true);
    const err = await apiClient.get('/animals/').catch((e) => e);
    expect(err.offlineSimulated).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe('accounts', () => {
  test('signed out: no cache reads or writes', async () => {
    signIn(null);
    replies['/animals/'] = { status: 200, data: [1] };
    await apiClient.get('/animals/');
    await settle();
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1'))).toBe(false);
    replies['/animals/'] = 'network';
    await expect(apiClient.get('/animals/')).rejects.toBeTruthy();
    expect(entryReads()).toEqual([]);
  });

  test("another account never sees the first account's cache", async () => {
    replies['/animals/'] = { status: 200, data: ['a-only'] };
    await apiClient.get('/animals/');
    await settle();
    signIn(USER_B);
    replies['/animals/'] = 'network';
    await expect(apiClient.get('/animals/')).rejects.toBeTruthy();
  });

  test('a response that lands after the account changed is not stored', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: AxiosAdapter = async (config) => {
      await gate;
      return { data: ['a-data'], status: 200, statusText: 'OK', headers: {}, config };
    };
    const pending = apiClient.get('/animals/', { adapter: slow });
    await settle();
    signIn(USER_B);
    release();
    await pending;
    await settle();
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1'))).toBe(false);
  });

  test("clearOfflineCache removes that account's copies only", async () => {
    replies['/animals/'] = { status: 200, data: ['a'] };
    await apiClient.get('/animals/');
    await settle();
    signIn(USER_B);
    replies['/animals/'] = { status: 200, data: ['b'] };
    await apiClient.get('/animals/');
    await settle();
    await clearOfflineCache('user-a');
    expect([...mockStore.keys()].some((k) => k.includes(':user-a:'))).toBe(false);
    replies['/animals/'] = 'network';
    expect((await apiClient.get('/animals/')).data).toEqual(['b']);
  });
});

describe('screen offline state (what the bar reads)', () => {
  test('oldestCacheAt picks the oldest cached piece and ignores fresh ones', () => {
    const a = { x: 1 };
    const b = [1];
    tagFromCache(a, 5_000);
    tagFromCache(b, 2_000);
    expect(oldestCacheAt([a, { fresh: true }, null, b, { fromCache: { at: 9_000 } }])).toBe(2_000);
    expect(oldestCacheAt([{ fresh: true }, null, 'x'])).toBeNull();
  });

  test('markCached marks only when something came from the cache', () => {
    const marks: number[] = [];
    const offline = { markFromCache: (at: number) => marks.push(at) };
    markCached(offline, { fresh: true }, null);
    expect(marks).toEqual([]);
    markCached(offline, { fromCache: { at: 7 } }, { fromCache: { at: 3 } });
    expect(marks).toEqual([3]);
  });

  test('keepCacheTag carries the signal onto a filtered copy', () => {
    const cached = [1, 2, 3];
    tagFromCache(cached, 4_000);
    const filtered = keepCacheTag(cached, cached.filter((n) => n > 1));
    expect(filtered).toEqual([2, 3]);
    expect(cacheAtOf(filtered)).toBe(4_000);
    const fresh = keepCacheTag([1], [1]);
    expect(cacheAtOf(fresh)).toBeNull();
  });

  test("Collection's Died archive is served offline from its own copy", async () => {
    replies['/animals/'] = { status: 200, data: [{ id: 'dead' }] };
    await apiClient.get('/animals/?status=deceased');
    await settle();
    replies['/animals/'] = 'network';
    const res = await apiClient.get('/animals/?status=deceased');
    expect(res.data).toEqual([{ id: 'dead' }]);
    // The working list is a different copy: nothing cached for it here.
    await expect(apiClient.get('/animals/')).rejects.toBeTruthy();
  });
});

describe('Simulate offline (admin testing aid)', () => {
  test('every request fails before the network, flagged offlineSimulated', async () => {
    await setSimulateOffline(true);
    const err = await apiClient.post('/animals/x/feedings', {}).catch((e) => e);
    expect(err.offlineSimulated).toBe(true);
    expect(isOfflineError(err)).toBe(true);
    expect(seen).toEqual([]);
  });

  test('allow-listed reads come from the cache while simulating', async () => {
    replies['/animals/'] = { status: 200, data: ['cached'] };
    await apiClient.get('/animals/');
    await settle();
    await setSimulateOffline(true);
    seen.length = 0;
    const res = await apiClient.get('/animals/');
    expect(res.data).toEqual(['cached']);
    expect(cacheAtOf(res)).not.toBeNull();
    expect(seen).toEqual([]);
  });

  test('an auth call while simulating keeps the session', async () => {
    const expired = jest.fn();
    authEvents.on(AUTH_EXPIRED_EVENT, expired);
    await setSimulateOffline(true);
    await expect(apiClient.get('/auth/me')).rejects.toMatchObject({ offlineSimulated: true });
    expect(expired).not.toHaveBeenCalled();
    expect(mockStore.get('hv_token')).toBe('tok');
    expect(mockStore.has('hv_user')).toBe(true);
    authEvents.off(AUTH_EXPIRED_EVENT, expired);
  });

  test('the switch is stored under offline_simulate_v1 and not read per request', async () => {
    await setSimulateOffline(true);
    expect(mockStore.get(OFFLINE_SIMULATE_KEY)).toBe('1');
    expect(isSimulatingOffline()).toBe(true);
    jest.clearAllMocks();
    await apiClient.get('/animals/').catch(() => null);
    await apiClient.get('/animals/limits').catch(() => null);
    const flagReads = (AsyncStorage.getItem as jest.Mock).mock.calls.filter((c) => c[0] === OFFLINE_SIMULATE_KEY);
    expect(flagReads).toEqual([]);
    await setSimulateOffline(false);
    expect(mockStore.has(OFFLINE_SIMULATE_KEY)).toBe(false);
    replies['/animals/'] = { status: 200, data: [] };
    await expect(apiClient.get('/animals/')).resolves.toBeTruthy();
  });

  test('a stored switch is picked up when the app starts', async () => {
    mockStore.set(OFFLINE_SIMULATE_KEY, '1');
    let fresh: typeof import('../../services/api') | undefined;
    jest.isolateModules(() => {
      fresh = require('../../services/api');
    });
    fresh!.apiClient.defaults.adapter = adapter;
    const err = await fresh!.apiClient.get('/animals/').catch((e: unknown) => e);
    expect((err as { offlineSimulated?: boolean }).offlineSimulated).toBe(true);
    expect(seen).toEqual([]);
  });
});
