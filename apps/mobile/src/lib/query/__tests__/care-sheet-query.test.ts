/**
 * TanStack Query pilot (offline mode Task 10, ADR-022): the invert care sheet
 * (app/invert-species/[id].tsx) reads through one persisted QueryClient.
 *
 * This app has no component renderer, so the screen is driven the way
 * `useQuery` drives it: a real QueryObserver on the real QueryClient
 * (src/lib/query/client.ts), the real query function (api-query.ts) over the
 * real apiClient + A interceptors, the real persister (persist.ts), and the
 * screen decision `queryScreenState` the screen renders from. Only the
 * transport (a fake axios adapter) and AsyncStorage (an in-memory map) are fake.
 */
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

// babel-preset-expo turns process.env.EXPO_PUBLIC_* into this ESM module, which
// jest doesn't transform. Same values, plain CommonJS.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: jest.fn(async (k: string) => (mockStore.has(k) ? (mockStore.get(k) as string) : null)),
    setItem: jest.fn(async (k: string, v: string) => {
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
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { persistQueryClientRestore, persistQueryClientSave, type PersistedClient } from '@tanstack/react-query-persist-client';
import { apiClient, API_BASE, clearOfflineCache, setSimulateOffline } from '../../../services/api';
import { keyForRequest } from '../../offline/routes';
import { offlineBarText } from '../../offline/copy';
import { apiQueryKey, apiQueryOptions } from '../api-query';
import {
  clearQueryCache,
  createAppQueryClient,
  createPersistOptions,
  isPersistedQueryKey,
  queryClient,
} from '../client';
import {
  RQ_CACHE_KEY,
  RQ_MAX_AGE_MS,
  RQ_PERSIST_BUSTER,
  createAccountPersister,
  prepareForStorage,
} from '../persist';
import { OfflineCopyError, isOfflineQueryError, queryScreenState, type QueryScreenOptions } from '../screen-state';

const ID = '3f2b8c1e-1111-4222-8333-444455556666';
const PATH = `/invert-species/${ID}`;
const KEY = ['invert-species', ID];
const USER_A = { id: 'user-a', username: 'a' };
const USER_B = { id: 'user-b', username: 'b' };
const OLD_SHEET = { id: ID, scientific_name: 'Hadogenes troglodytes', care_level: 'beginner' };
const FRESH_SHEET = { id: ID, scientific_name: 'Hadogenes troglodytes', care_level: 'intermediate' };
const HOUR = 60 * 60 * 1000;

type Reply = { status: number; data: unknown } | 'network' | 'timeout';
let replies: Record<string, Reply> = {};
const seen: string[] = [];

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(API_BASE, '').split('?')[0];
  seen.push(`${(config.method ?? 'get').toUpperCase()} ${path}`);
  const r = replies[path] ?? { status: 404, data: { detail: 'Not Found' } };
  if (r === 'network') throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config);
  if (r === 'timeout') throw new AxiosError('timeout of 30000ms exceeded', AxiosError.ECONNABORTED, config);
  const response = { data: r.data, status: r.status, statusText: String(r.status), headers: {}, config };
  if (r.status >= 200 && r.status < 300) return response;
  throw new AxiosError(`Request failed with status code ${r.status}`, AxiosError.ERR_BAD_RESPONSE, config, null, response);
};

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 8; i++) await tick();
};
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  if (!cond()) throw new Error('timed out waiting');
}

const signIn = (user: object | null) => {
  if (user) {
    mockStore.set('user', JSON.stringify(user));
    mockStore.set('auth_token', 'tok');
  } else {
    mockStore.delete('user');
    mockStore.delete('auth_token');
  }
};

const accountNow = async () => {
  const raw = mockStore.get('user');
  return raw ? (JSON.parse(raw).id as string) : null;
};
const freshPersistOptions = () => createPersistOptions(AsyncStorage, accountNow);

// Every client made here is cleared after each test: a query's gcTime is 7
// days, and its timer would otherwise keep jest from exiting.
const clients: QueryClient[] = [];
const newClient = () => {
  const c = createAppQueryClient();
  clients.push(c);
  return c;
};

/** A previous session of `user` left this care sheet on the phone, loaded at `at`. */
async function persistSheetFromEarlierSession(data: unknown, at: number): Promise<void> {
  const earlier = newClient();
  earlier.setQueryData(KEY, data, { updatedAt: at });
  const opts = freshPersistOptions();
  await persistQueryClientSave({ queryClient: earlier, ...opts });
  await settle();
}

/** App start: a new QueryClient restored from the phone (what PersistQueryClientProvider does first). */
async function launch(): Promise<QueryClient> {
  const client = newClient();
  await persistQueryClientRestore({ queryClient: client, ...freshPersistOptions() });
  return client;
}

/**
 * Open the care sheet the way the screen does (useApiQueryScreen): one
 * observer on the pilot's query; `before` = what the screen shows while the
 * request is out, `after` = once it answered.
 */
async function openSheet(client: QueryClient, opts: QueryScreenOptions = {}) {
  const mountedAt = Date.now();
  const observer = new QueryObserver(client, apiQueryOptions<typeof FRESH_SHEET>(PATH));
  const stateOf = () => {
    const r = observer.getCurrentResult();
    return queryScreenState(
      {
        hasData: r.data !== undefined,
        dataUpdatedAt: r.dataUpdatedAt,
        error: r.error,
        errorUpdatedAt: r.errorUpdatedAt,
        fetching: r.isFetching,
        mountedAt,
        dataWasShown: false,
      },
      opts,
    );
  };
  const unsubscribe = observer.subscribe(() => undefined);
  const before = stateOf();
  await waitFor(() => !observer.getCurrentResult().isFetching);
  const after = stateOf();
  const data = observer.getCurrentResult().data;
  unsubscribe();
  return { before, after, data };
}

const barFor = (state: ReturnType<typeof queryScreenState>) =>
  state.kind === 'data' && state.offlineSince !== null ? offlineBarText(Date.now() - state.offlineSince) : null;

beforeAll(() => {
  apiClient.defaults.adapter = adapter;
});

afterEach(() => {
  for (const c of clients.splice(0)) c.clear();
  queryClient.clear();
});

beforeEach(async () => {
  mockStore.clear();
  replies = {};
  seen.length = 0;
  await setSimulateOffline(false);
  queryClient.clear();
  signIn(USER_A);
});

describe('care sheet through TanStack Query', () => {
  test('care sheet renders from persisted query offline', async () => {
    const loadedAt = Date.now() - 2 * HOUR;
    await persistSheetFromEarlierSession(OLD_SHEET, loadedAt);
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(true);

    const client = await launch();
    replies[PATH] = 'timeout'; // no connection; nothing in the A cache
    const { before, after, data } = await openSheet(client);

    expect(before).toEqual({ kind: 'loading' });
    expect(after).toEqual({ kind: 'data', offlineSince: loadedAt });
    expect(data).toEqual(OLD_SHEET);
    expect(barFor(after)).toBe('Offline · showing what you last loaded 2 h ago');
    // Today's single request, through apiClient.
    expect(seen).toEqual([`GET ${PATH}`]);
  });

  test('online renders fresh data with no bar (one request, same as before)', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - 2 * HOUR);
    const client = await launch();
    replies[PATH] = { status: 200, data: FRESH_SHEET };

    const { before, after, data } = await openSheet(client);

    // The persisted copy is NOT shown while online: loading, then fresh.
    expect(before).toEqual({ kind: 'loading' });
    expect(after).toEqual({ kind: 'data', offlineSince: null });
    expect(barFor(after)).toBeNull();
    expect(data).toEqual(FRESH_SHEET);
    expect(seen).toEqual([`GET ${PATH}`]);
  });

  test('nothing on the phone offline shows Not available offline', async () => {
    const client = await launch();
    replies[PATH] = 'timeout';
    const { after } = await openSheet(client);
    expect(after).toEqual({ kind: 'not-available' });
  });

  test('Simulate offline uses the persisted copy too', async () => {
    const loadedAt = Date.now() - 30 * 60 * 1000;
    await persistSheetFromEarlierSession(OLD_SHEET, loadedAt);
    const client = await launch();
    await setSimulateOffline(true);
    const { after } = await openSheet(client);
    expect(after).toEqual({ kind: 'data', offlineSince: loadedAt });
    expect(barFor(after)).toBe('Offline · showing what you last loaded 30 min ago');
    expect(seen).toEqual([]);
  });

  test("a real server error keeps today's message, even with a copy on the phone", async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    const client = await launch();
    replies[PATH] = { status: 500, data: { detail: 'boom' } };
    const { after } = await openSheet(client);
    expect(after.kind).toBe('error');
    expect(after.kind === 'error' && (after.error as Error).message).toBe('Request failed with status code 500');
  });

  test('the A read cache copy shows with its own age when the query has none', async () => {
    // Viewed before this release: only the A cache has it, stored 3 h ago.
    const realNow = Date.now;
    const earlier = realNow() - 3 * HOUR;
    replies[PATH] = { status: 200, data: OLD_SHEET };
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => earlier);
    await apiClient.get(PATH);
    await settle();
    spy.mockRestore();

    const client = await launch();
    replies[PATH] = 'timeout';
    seen.length = 0;
    const { after, data } = await openSheet(client);

    expect(after).toEqual({ kind: 'data', offlineSince: earlier });
    expect(data).toEqual(OLD_SHEET);
    expect(barFor(after)).toBe('Offline · showing what you last loaded 3 h ago');
    expect(client.getQueryState(KEY)?.dataUpdatedAt).toBe(earlier);
    expect(seen).toEqual([`GET ${PATH}`]);
  });

  test('a newer copy held by the query is not replaced by an older A copy', async () => {
    const realNow = Date.now;
    const aAt = realNow() - 5 * HOUR;
    replies[PATH] = { status: 200, data: OLD_SHEET };
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => aAt);
    await apiClient.get(PATH);
    await settle();
    spy.mockRestore();

    const rqAt = Date.now() - HOUR;
    await persistSheetFromEarlierSession(FRESH_SHEET, rqAt);
    const client = await launch();
    replies[PATH] = 'timeout';
    const { after, data } = await openSheet(client);
    expect(after).toEqual({ kind: 'data', offlineSince: rqAt });
    expect(data).toEqual(FRESH_SHEET);
  });
});

describe('per account', () => {
  test('the persisted cache does not leak across accounts', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    // Another account signs in on this phone (no sign-out ran, e.g. a crash).
    signIn(USER_B);
    const client = await launch();
    expect(client.getQueryData(KEY)).toBeUndefined();
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);

    replies[PATH] = 'timeout';
    const { after } = await openSheet(client);
    expect(after).toEqual({ kind: 'not-available' });
  });

  test('signed out at launch restores nothing and deletes the copy', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    signIn(null);
    const client = await launch();
    expect(client.getQueryData(KEY)).toBeUndefined();
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);
  });

  test('saves are stamped with the account and skipped when it changes before the write', async () => {
    const storage = { getItem: jest.fn(), setItem: jest.fn(async () => undefined), removeItem: jest.fn(async () => undefined) };
    const accountId = jest.fn().mockResolvedValueOnce('user-a').mockResolvedValueOnce('user-b');
    const persister = createAccountPersister({ storage, accountId });
    const client = newClient();
    client.setQueryData(KEY, OLD_SHEET);
    await persistQueryClientSave({ queryClient: client, persister });
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  test('a save queued before sign-out is not written after signing back in as the same account', async () => {
    const persister = createAccountPersister({ storage: AsyncStorage, accountId: accountNow, throttleTime: 150 });
    const client = newClient();
    client.setQueryData(KEY, OLD_SHEET);
    // The first save writes at once; the second is stamped for A and waits out
    // the throttle (not awaited: it is still queued).
    await persistQueryClientSave({ queryClient: client, persister });
    const queued = persistQueryClientSave({ queryClient: client, persister });
    await settle();
    // A signs out (cache cleared) and signs straight back in, inside the throttle.
    await clearQueryCache(client, AsyncStorage);
    signIn(USER_A);
    await new Promise<void>((r) => setTimeout(r, 400));
    await queued.catch(() => undefined);
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);
  });

  test('a save made after the clear is stamped with the new session and is written', async () => {
    const persister = createAccountPersister({ storage: AsyncStorage, accountId: accountNow, throttleTime: 0 });
    const client = newClient();
    await clearQueryCache(client, AsyncStorage);
    client.setQueryData(KEY, OLD_SHEET);
    await persistQueryClientSave({ queryClient: client, persister });
    await settle();
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(true);
    const restored = await launch();
    expect(restored.getQueryData(KEY)).toEqual(OLD_SHEET);
  });

  test('a save while signed out removes the copy instead of writing', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    signIn(null);
    const client = newClient();
    client.setQueryData(KEY, OLD_SHEET);
    await persistQueryClientSave({ queryClient: client, ...freshPersistOptions() });
    await settle();
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);
  });

  test('sign-out and account deletion clear the query cache (clearOfflineCache)', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    queryClient.setQueryData(KEY, OLD_SHEET);
    await clearOfflineCache(USER_A.id);
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);
    expect(queryClient.getQueryData(KEY)).toBeUndefined();
  });

  test('a forced sign-out (401) clears the query cache', async () => {
    await persistSheetFromEarlierSession(OLD_SHEET, Date.now() - HOUR);
    queryClient.setQueryData(KEY, OLD_SHEET);
    replies['/inverts/'] = { status: 401, data: { detail: 'expired' } };
    await expect(apiClient.get('/inverts/')).rejects.toMatchObject({ response: { status: 401 } });
    await settle();
    expect(mockStore.has(RQ_CACHE_KEY)).toBe(false);
    expect(queryClient.getQueryData(KEY)).toBeUndefined();
  });

  test('clearQueryCache never throws', async () => {
    const storage = {
      getItem: jest.fn(),
      setItem: jest.fn(),
      removeItem: jest.fn(async () => {
        throw new Error('disk');
      }),
    };
    await expect(clearQueryCache(newClient(), storage)).resolves.toBeUndefined();
  });
});

describe('keys and what is persisted', () => {
  test('the pilot key is the routes.ts key for that GET', () => {
    expect(apiQueryKey(PATH)).toEqual(keyForRequest('GET', PATH, undefined, API_BASE));
    expect(apiQueryKey(PATH)).toEqual(KEY);
    expect(apiQueryOptions(PATH).queryKey).toEqual(KEY);
  });

  test('a path routes.ts does not know gets its own key, never persisted', () => {
    expect(apiQueryKey('/invert-species/not-a-uuid')).toEqual(['api', '/invert-species/not-a-uuid']);
    expect(isPersistedQueryKey(apiQueryKey('/invert-species/not-a-uuid'))).toBe(false);
  });

  test('only the care sheet is persisted, never other queries', () => {
    expect(isPersistedQueryKey(KEY)).toBe(true);
    expect(isPersistedQueryKey(['invert-species', ID, 'keeper-signals'])).toBe(false);
    expect(isPersistedQueryKey(['invert', ID])).toBe(false);
    expect(isPersistedQueryKey(['inverts', 'list'])).toBe(false);
  });

  test('a save holds only care sheets with data, and no errors', async () => {
    const client = newClient();
    client.setQueryData(KEY, OLD_SHEET);
    client.setQueryData(['inverts', 'list'], [{ id: 'x' }]);
    client.setQueryData(['invert-species', ID, 'keeper-signals'], { n: 1 });
    // A care sheet whose last fetch failed offline still holds its copy.
    const OTHER = '3f2b8c1e-2222-4222-8333-444455556666';
    client.setQueryData(['invert-species', OTHER], FRESH_SHEET, { updatedAt: Date.now() - HOUR });
    await client
      .fetchQuery({
        queryKey: ['invert-species', OTHER],
        queryFn: async () => {
          throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, { headers: { Authorization: 'Bearer secret' } } as never);
        },
      })
      .catch(() => undefined);

    await persistQueryClientSave({ queryClient: client, ...freshPersistOptions() });
    await settle();
    const raw = mockStore.get(RQ_CACHE_KEY) as string;
    const stored = JSON.parse(raw) as PersistedClient;
    expect(stored.buster).toMatch(new RegExp(`^${USER_A.id}@\\d+$`));
    expect(stored.clientState.queries.map((q) => q.queryKey).sort()).toEqual([KEY, ['invert-species', OTHER]].sort());
    expect(stored.clientState.mutations).toEqual([]);
    for (const q of stored.clientState.queries) {
      expect(q.state.status).toBe('success');
      expect(q.state.error).toBeNull();
    }
    expect(raw).not.toContain('secret');
  });

  test('copies older than 7 days are dropped and at most 50 are kept, newest first', () => {
    const now = 1_000_000_000_000;
    const q = (i: number, at: number) => ({
      queryKey: ['invert-species', `id-${i}`],
      queryHash: `h${i}`,
      dehydratedAt: now,
      state: {
        data: { i },
        dataUpdatedAt: at,
        dataUpdateCount: 1,
        error: null,
        errorUpdatedAt: 0,
        errorUpdateCount: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: false,
        status: 'success' as const,
        fetchStatus: 'idle' as const,
      },
    });
    const client: PersistedClient = {
      buster: 'user-a',
      timestamp: now,
      clientState: {
        mutations: [],
        queries: [q(0, now - RQ_MAX_AGE_MS - 1), ...Array.from({ length: 60 }, (_, i) => q(i + 1, now - i * 1000))],
      },
    };
    const out = prepareForStorage(client, now);
    expect(out.clientState.queries).toHaveLength(50);
    expect(out.clientState.queries[0].queryKey).toEqual(['invert-species', 'id-1']);
    expect(out.clientState.queries.some((x) => x.queryKey[1] === 'id-0')).toBe(false);
  });

  test('the provider options use the per-account buster and the 7-day max age', () => {
    const opts = freshPersistOptions();
    expect(opts.buster).toBe(RQ_PERSIST_BUSTER);
    expect(opts.maxAge).toBe(RQ_MAX_AGE_MS);
  });

  test('the client never retries, refetches on focus or reconnect', () => {
    const d = newClient().getDefaultOptions().queries;
    expect(d?.retry).toBe(false);
    expect(d?.refetchOnWindowFocus).toBe(false);
    expect(d?.refetchOnReconnect).toBe(false);
    expect(d?.networkMode).toBe('always');
    expect(d?.gcTime).toBe(RQ_MAX_AGE_MS);
  });
});

describe('queryScreenState', () => {
  const base = {
    hasData: false,
    dataUpdatedAt: 0,
    error: null as unknown,
    errorUpdatedAt: 0,
    fetching: true,
    mountedAt: 1000,
    dataWasShown: false,
  };
  const offline = new AxiosError('Network Error', AxiosError.ERR_NETWORK);
  const server = Object.assign(new AxiosError('Request failed with status code 500'), { response: { status: 500 } });

  test('loading until this visit answers, even with a persisted copy', () => {
    expect(queryScreenState({ ...base, hasData: true, dataUpdatedAt: 500 })).toEqual({ kind: 'loading' });
  });
  test('offline with a copy: the copy and its age; without: not available (never both)', () => {
    expect(
      queryScreenState({ ...base, hasData: true, dataUpdatedAt: 500, error: offline, errorUpdatedAt: 1001, fetching: false }),
    ).toEqual({ kind: 'data', offlineSince: 500 });
    expect(queryScreenState({ ...base, error: offline, errorUpdatedAt: 1001, fetching: false })).toEqual({ kind: 'not-available' });
    expect(isOfflineQueryError(new OfflineCopyError(1))).toBe(true);
  });
  test('Retry from Not available shows loading while it runs', () => {
    expect(queryScreenState({ ...base, error: offline, errorUpdatedAt: 1001, fetching: true })).toEqual({ kind: 'loading' });
  });
  test('server error: error; a refresh that fails keeps the sheet only where the screen asked', () => {
    const shown = { ...base, hasData: true, dataUpdatedAt: 1200, error: server, errorUpdatedAt: 1300, fetching: false, dataWasShown: true };
    expect(queryScreenState(shown).kind).toBe('error');
    expect(queryScreenState(shown, { keepDataOnServerError: true })).toEqual({ kind: 'data', offlineSince: null });
    // First load failing with a server error never shows the persisted copy.
    expect(
      queryScreenState({ ...shown, dataUpdatedAt: 500, dataWasShown: false }, { keepDataOnServerError: true }).kind,
    ).toBe('error');
  });
});
