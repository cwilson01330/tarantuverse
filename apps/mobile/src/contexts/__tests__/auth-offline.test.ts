/**
 * AuthContext + offline (spec 2026-12-01 section 9, call 10 and call 7).
 *
 *  - Opening the app with no connection must keep the stored session: only a
 *    401 signs a keeper out, never a failed /auth/me.
 *  - Signing out clears that account's read cache (and only that account's).
 *
 * AuthProvider runs for real against the real apiClient; React's hooks are a
 * small harness (no renderer in this app), the transport is a fake adapter
 * and AsyncStorage is an in-memory map.
 */
import { AxiosError, type AxiosAdapter } from 'axios';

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

// Native neighbours of AuthContext. Not under test.
jest.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }), { virtual: true });
jest.mock('../../services/google-signin', () => ({
  signInWithGoogle: jest.fn(),
  signInWithApple: jest.fn(),
  signOutFromGoogle: jest.fn(async () => undefined),
  isGoogleSignInAvailable: () => false,
}));
jest.mock('../../services/notifications', () => ({ registerPushToken: jest.fn(async () => undefined) }));
jest.mock('../../lib/co-keepers', () => ({ clearSharedCache: jest.fn() }));

// Just-enough React: hook slots per render, effects run on the first render only.
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  const h: { slots: unknown[]; i: number; mounted: boolean; pending: (() => void)[] } = {
    slots: [],
    i: 0,
    mounted: false,
    pending: [],
  };
  (globalThis as any).__authHarness = h;
  return {
    ...actual,
    useState: (init: unknown) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [
        h.slots[idx],
        (v: unknown) => {
          // eslint-disable-next-line @typescript-eslint/ban-types
          h.slots[idx] = typeof v === 'function' ? (v as Function)(h.slots[idx]) : v;
        },
      ];
    },
    useRef: (init: unknown) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = { current: init };
      return h.slots[idx];
    },
    useCallback: (fn: unknown) => fn,
    // Like React: effects run after the render that declared them.
    useEffect: (fn: () => void | (() => void)) => {
      if (!h.mounted) h.pending.push(() => void fn());
    },
  };
});

import { apiClient, API_BASE } from '../../services/api';
import { AuthProvider } from '../AuthContext';

const harness = () =>
  (globalThis as any).__authHarness as { slots: unknown[]; i: number; mounted: boolean; pending: (() => void)[] };

/** Render AuthProvider once (first call mounts) and return its context value. */
function render(): any {
  const h = harness();
  h.i = 0;
  const el = AuthProvider({ children: null }) as any;
  h.mounted = true;
  const effects = h.pending.splice(0);
  for (const run of effects) run();
  return el.props.value;
}

function mount() {
  const h = harness();
  h.slots = [];
  h.mounted = false;
  h.pending = [];
  return render();
}

let meReply: 'network' | 'timeout' | 401 | 200 = 'network';
const adapter: AxiosAdapter = async (config) => {
  const path = String(config.url).replace(API_BASE, '');
  if (path.startsWith('/auth/me')) {
    if (meReply === 'network') throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config);
    if (meReply === 'timeout') throw new AxiosError('timeout', AxiosError.ECONNABORTED, config);
    if (meReply === 401) {
      const response = { data: { detail: 'expired' }, status: 401, statusText: '401', headers: {}, config };
      throw new AxiosError('401', AxiosError.ERR_BAD_REQUEST, config, null, response);
    }
    return { data: USER, status: 200, statusText: 'OK', headers: {}, config };
  }
  return { data: [], status: 200, statusText: 'OK', headers: {}, config };
};

const USER = { id: 'keeper-1', username: 'k', email: 'k@example.com', display_name: 'K', collection_visibility: 'private' };

beforeAll(() => {
  apiClient.defaults.adapter = adapter;
});

beforeEach(() => {
  jest.useFakeTimers();
  mockStore.clear();
  mockStore.set('auth_token', 'stored-token');
  mockStore.set('user', JSON.stringify(USER));
});

afterEach(() => {
  jest.useRealTimers();
});

describe('opening the app offline', () => {
  test.each(['network', 'timeout'] as const)('network failure on /auth/me keeps the session (%s)', async (kind) => {
    meReply = kind;
    mount();
    await jest.advanceTimersByTimeAsync(10_000);
    const value = render();
    expect(value.isLoading).toBe(false);
    expect(value.token).toBe('stored-token');
    expect(value.user?.id).toBe('keeper-1');
    expect(mockStore.get('auth_token')).toBe('stored-token');
    expect(mockStore.has('user')).toBe(true);
  });

  test('opening the app with Simulate offline on keeps the session', async () => {
    const api = require('../../services/api');
    meReply = 200; // the server would answer, but the switch fails the call first
    await api.setSimulateOffline(true);
    try {
      mount();
      await jest.advanceTimersByTimeAsync(10_000);
      const value = render();
      expect(value.isLoading).toBe(false);
      expect(value.token).toBe('stored-token');
      expect(value.user?.id).toBe('keeper-1');
      expect(mockStore.get('auth_token')).toBe('stored-token');
    } finally {
      await api.setSimulateOffline(false);
    }
  });

  test('a 401 on /auth/me still signs out (unchanged)', async () => {
    meReply = 401;
    mount();
    await jest.advanceTimersByTimeAsync(10_000);
    const value = render();
    expect(value.token).toBeNull();
    expect(value.user).toBeNull();
    expect(mockStore.has('auth_token')).toBe(false);
  });
});

describe('signing out', () => {
  test("logout clears this account's cache", async () => {
    meReply = 200;
    mockStore.set('offline_cache_v1:tv:keeper-1:index', JSON.stringify([['["inverts","list"]', 10]]));
    mockStore.set('offline_cache_v1:tv:keeper-1:e:["inverts","list"]', JSON.stringify({ data: [], at: 1 }));
    mockStore.set('offline_cache_v1:tv:someone-else:index', JSON.stringify([['["inverts","list"]', 10]]));
    mockStore.set('offline_cache_v1:hv:keeper-1:index', JSON.stringify([]));
    mount();
    await jest.advanceTimersByTimeAsync(10_000);

    await render().logout();
    await jest.advanceTimersByTimeAsync(10);

    const left = [...mockStore.keys()].filter((k) => k.startsWith('offline_cache_v1'));
    expect(left.sort()).toEqual(['offline_cache_v1:hv:keeper-1:index', 'offline_cache_v1:tv:someone-else:index']);
    expect(mockStore.has('auth_token')).toBe(false);
    expect(render().user).toBeNull();
  });

  test('logout turns the Simulate offline switch off, so the next sign-in can reach the server', async () => {
    const api = require('../../services/api');
    meReply = 200;
    mount();
    await jest.advanceTimersByTimeAsync(10_000);
    await api.setSimulateOffline(true);
    await render().logout();
    expect(api.isSimulatingOffline()).toBe(false);
    expect(mockStore.has('offline_simulate_v1')).toBe(false);
  });
});
