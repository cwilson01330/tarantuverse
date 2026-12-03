/**
 * API client for Herpetoverse mobile.
 *
 * Points at the shared Tarantuverse backend — same user table, same auth
 * endpoints, same reptile CRUD routes. The only thing specific to
 * Herpetoverse here is the AsyncStorage key name: `hv_token` (not
 * `auth_token`) so a user signed into the Tarantuverse mobile app on the
 * same device stays independently signed in there.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { createCacheStore, type QueryKey } from '../lib/offline/cache';
import { isOfflineError } from '../lib/offline/detect';
import { isAbsoluteUrl } from '../lib/offline/route-engine';
import { keyForRequest } from '../lib/offline/routes';
import { tagFromCache } from '../lib/offline/state';

const API_URL = process.env.EXPO_PUBLIC_API_URL || 'https://tarantuverse-api.onrender.com';

/** apiClient's baseURL. Only requests under it are ever cached. */
export const API_BASE = `${API_URL}/api/v1`;

export const TOKEN_KEY = 'hv_token';
export const USER_KEY = 'hv_user';

/**
 * Tiny event emitter — replaces Node's `events.EventEmitter`, which
 * doesn't ship in React Native's runtime. Older Expo SDKs polyfilled it
 * via Metro; SDK 54+ doesn't, and EAS production builds break on the
 * missing import (we hit this on Tarantuverse mobile 2026-04-24). We
 * only use .on/.off/.emit with no payload, so a 15-line implementation
 * covers the contract without a polyfill.
 */
type AuthEventHandler = () => void;
class AuthEventEmitter {
  private handlers = new Map<string, Set<AuthEventHandler>>();

  on(event: string, fn: AuthEventHandler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
  }

  off(event: string, fn: AuthEventHandler) {
    this.handlers.get(event)?.delete(fn);
  }

  emit(event: string) {
    this.handlers.get(event)?.forEach((fn) => fn());
  }
}

/** Emitted when a 401 is received — AuthContext listens and forces logout. */
export const authEvents = new AuthEventEmitter();
export const AUTH_EXPIRED_EVENT = 'auth:expired';

/**
 * Endpoints where a 401 means "bad credentials" rather than "session
 * expired". Getting a 401 here must NOT trigger auto-logout.
 *
 * `/auth/refresh` is deliberately NOT listed: it authenticates with the stored
 * token, so a 401 there means that token is revoked or expired - the session
 * really is over, and the same forced sign-out as any other 401 is correct.
 * (Any other failure of a refresh - offline, 5xx - never reaches this branch
 * and the token is kept; see AuthContext.refreshSession.)
 */
const AUTH_ENDPOINTS_NO_AUTO_LOGOUT = [
  '/auth/login',
  '/auth/register',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
  '/auth/resend-verification',
];

export const apiClient = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' },
  timeout: 30000,
});

apiClient.interceptors.request.use(
  async (config) => {
    const token = await AsyncStorage.getItem(TOKEN_KEY);
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error),
);

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    if (error.response?.status === 401) {
      const url: string = error.config?.url ?? '';
      const isCredentialCheck = AUTH_ENDPOINTS_NO_AUTO_LOGOUT.some((endpoint) =>
        url.includes(endpoint),
      );
      if (!isCredentialCheck) {
        // Whose cache to clear: read BEFORE the stored user goes. Never throws.
        const expiredAccount = await offlineAccountId();
        await AsyncStorage.removeItem(TOKEN_KEY);
        await AsyncStorage.removeItem(USER_KEY);
        accountMirror = null;
        // A forced sign-out ends the session like a logout does: this account's
        // offline copies go too (fire-and-forget; clearOfflineCache never throws).
        if (expiredAccount) void clearOfflineCache(expiredAccount);
        authEvents.emit(AUTH_EXPIRED_EVENT);
      }
    }
    return Promise.reject(error);
  },
);

// ---------------------------------------------------------------------------
// Offline mode (spec docs/superpowers/specs/2026-12-01-offline-mode-design.md)
//
// Read cache: a successful allow-listed GET (src/lib/offline/routes.ts) is
// stored for the signed-in account; when the same GET later fails OFFLINE (no
// response, timeout, 502/503/504, or Simulate offline) it resolves from that
// copy with `response.fromCache = { at }` instead (a connection the phone
// dropped by itself is first tried once more; see isDroppedConnection). Everything else - every
// online answer, every 4xx/5xx other than 502-504, every non-allow-listed
// request - behaves exactly as before. A cache failure never changes a
// request's outcome: writes are fire-and-forget, reads fall back to the
// original error.
//
// The interceptors below are registered AFTER the token / 401 ones, so the
// request one runs first and the response ones run last.
// ---------------------------------------------------------------------------

/** AsyncStorage key of the admin-only "Simulate offline" switch. */
export const OFFLINE_SIMULATE_KEY = 'offline_simulate_v1';
/** Cache entries kept per account (one animal detail costs ~10). */
const OFFLINE_CACHE_MAX_ENTRIES = 300;

const devLog = (what: string, err: unknown) => {
  if (typeof __DEV__ !== 'undefined' && __DEV__) console.warn(`[offline] ${what}`, err);
};

// Read once at start-up, then kept in memory; requests never read storage for it.
let simulateOffline = false;
let simulateTouched = false;
const simulateLoaded: Promise<void> = (async () => {
  try {
    const v = await AsyncStorage.getItem(OFFLINE_SIMULATE_KEY);
    if (!simulateTouched) simulateOffline = v === '1';
  } catch (e) {
    devLog('could not read the simulate switch', e);
  }
})();

export function isSimulatingOffline(): boolean {
  return simulateOffline;
}

/** Admin testing aid. Turned off again by sign-out (AuthContext.logout). */
export async function setSimulateOffline(on: boolean): Promise<void> {
  simulateTouched = true;
  simulateOffline = on;
  try {
    if (on) await AsyncStorage.setItem(OFFLINE_SIMULATE_KEY, '1');
    else await AsyncStorage.removeItem(OFFLINE_SIMULATE_KEY);
  } catch (e) {
    devLog('could not save the simulate switch', e);
  }
}

/**
 * The signed-in account: the id on the stored user object (the same one
 * AuthContext keeps; it is removed on sign-out and on a 401). null = signed
 * out, which means no cache reads or writes.
 */
export async function offlineAccountId(): Promise<string | null> {
  let found: string | null = null;
  try {
    const raw = await AsyncStorage.getItem(USER_KEY);
    if (raw) {
      const id = (JSON.parse(raw) as { id?: unknown } | null)?.id;
      found = typeof id === 'string' && id ? id : null;
    }
  } catch {
    found = null;
  }
  accountMirror = found;
  return found;
}

/**
 * Last account `offlineAccountId()` read (null after a 401 sign-out or before
 * any read). Synchronous, for the outbox's `isCurrent` check, which runs
 * between sends. It can only lag towards null or the previous read, so the
 * outbox flush also re-reads storage before each send (flushTriggers.ts).
 */
let accountMirror: string | null = null;
export function signedInAccountIdSync(): string | null {
  return accountMirror;
}

/**
 * Called after every real 2xx answer (never a cached one). The outbox uses it
 * to send waiting entries once requests succeed again (flushTriggers.ts).
 * A listener can never change a request's outcome.
 */
type ApiSuccessListener = (config: InternalAxiosRequestConfig) => void;
const successListeners = new Set<ApiSuccessListener>();
export function onApiSuccess(fn: ApiSuccessListener): () => void {
  successListeners.add(fn);
  return () => {
    successListeners.delete(fn);
  };
}

const cacheFor = (accountId: string) =>
  createCacheStore(AsyncStorage, { accountId, app: 'hv', maxEntries: OFFLINE_CACHE_MAX_ENTRIES });

/**
 * Also cleared with the read cache: the TanStack Query cache (src/lib/query/
 * client.ts registers here, so this file never imports it).
 */
type CacheClearedListener = (accountId: string) => Promise<void> | void;
const cacheClearedListeners = new Set<CacheClearedListener>();
export function onOfflineCacheCleared(fn: CacheClearedListener): () => void {
  cacheClearedListeners.add(fn);
  return () => {
    cacheClearedListeners.delete(fn);
  };
}

/** Remove one account's cached copies (sign-out, account deletion). Never throws. */
export async function clearOfflineCache(accountId: string): Promise<void> {
  try {
    await cacheFor(accountId).clearAccount(accountId);
  } catch (e) {
    devLog('could not clear the cache', e);
  }
  for (const fn of cacheClearedListeners) {
    try {
      await fn(accountId);
    } catch (e) {
      devLog('could not clear the query cache', e);
    }
  }
}

/** Cache key for a request config, or null when it isn't cached. */
function cacheKeyFor(config: InternalAxiosRequestConfig | undefined): QueryKey | null {
  try {
    if (!config?.url) return null;
    const url = config.url;
    // Relative URLs resolve against the request's own baseURL; keyForRequest
    // then refuses anything that isn't under API_BASE.
    const full = isAbsoluteUrl(url)
      ? url
      : `${(config.baseURL ?? '').replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
    return keyForRequest(config.method ?? 'get', full, config.params, API_BASE);
  } catch (e) {
    devLog('could not key a request', e);
    return null;
  }
}

/** Account each cacheable request was sent under (so a late answer can't land in another account). */
const sentAs = new WeakMap<object, string | null>();

function simulatedOfflineError(config: InternalAxiosRequestConfig): AxiosError {
  const err = new AxiosError('Network Error (simulated offline)', AxiosError.ERR_NETWORK, config);
  (err as AxiosError & { offlineSimulated: boolean }).offlineSimulated = true;
  return err;
}

/**
 * A connection the phone dropped by itself. iOS closes sockets when the app is
 * locked or sent to the background, on resume and on a Wi-Fi / cellular
 * handoff; the request then fails as ERR_NETWORK with no response while the
 * server is fine (it logs a 499). Treating that one failure as "offline"
 * showed the bar over a working connection, so an allow-listed GET that fails
 * this way is tried once more, about DROPPED_RETRY_DELAY_MS later, before the
 * phone's copy answers. Timeouts, any HTTP answer (5xx, 401...), Simulate
 * offline and every non-GET are never retried.
 */
export const DROPPED_RETRY_DELAY_MS = 300;
/** The retry gets its own, shorter limit: a flaky link shouldn't hold a screen for another 30 s. */
export const DROPPED_RETRY_TIMEOUT_MS = 10000;
/** Set on the retried request's config, so a retry is never retried again. */
const DROPPED_RETRY_FLAG = '__offlineDroppedRetry';

function isDroppedConnection(error: unknown, config: InternalAxiosRequestConfig): boolean {
  const e = error as { response?: unknown; code?: string; offlineSimulated?: boolean } | null;
  if (!e || e.response || e.offlineSimulated === true) return false;
  if (e.code !== AxiosError.ERR_NETWORK) return false;
  if ((config.method ?? 'get').toLowerCase() !== 'get') return false;
  return (config as unknown as Record<string, unknown>)[DROPPED_RETRY_FLAG] !== true;
}

apiClient.interceptors.request.use(async (config) => {
  await simulateLoaded;
  if (simulateOffline) throw simulatedOfflineError(config);
  if (cacheKeyFor(config)) sentAs.set(config, await offlineAccountId());
  return config;
});

async function storeResponse(config: InternalAxiosRequestConfig, data: unknown): Promise<void> {
  try {
    const key = cacheKeyFor(config);
    const accountId = sentAs.get(config);
    if (!key || !accountId) return;
    // Signed out or switched accounts while the request was out: drop it.
    if ((await offlineAccountId()) !== accountId) return;
    await cacheFor(accountId).set(key, data, Date.now());
  } catch (e) {
    devLog('could not store a response', e);
  }
}

apiClient.interceptors.response.use(
  (response) => {
    if (response.config) {
      void storeResponse(response.config, response.data);
      successListeners.forEach((fn) => {
        try {
          fn(response.config);
        } catch (e) {
          devLog('a success listener failed', e);
        }
      });
    }
    return response;
  },
  async (error) => {
    if (!isOfflineError(error)) return Promise.reject(error);
    const config: InternalAxiosRequestConfig | undefined = error?.config;
    try {
      const key = cacheKeyFor(config);
      if (!config || !key) return Promise.reject(error);
      const accountId = await offlineAccountId();
      if (!accountId) return Promise.reject(error);
      // Sent under another account (sign-in changed meanwhile): not ours to answer.
      if (sentAs.has(config) && sentAs.get(config) !== accountId) return Promise.reject(error);
      if (isDroppedConnection(error, config)) {
        await new Promise<void>((resolve) => setTimeout(resolve, DROPPED_RETRY_DELAY_MS));
        // Signed out or switched accounts during the wait: no retry under a
        // different account; the original error stands.
        if ((await offlineAccountId()) !== sentAs.get(config)) return Promise.reject(error);
        // The retry runs through every interceptor: an answer is stored and
        // returned like any online answer (no fromCache), a 401 signs out as
        // usual, and a second drop comes back here flagged, so it is answered
        // from the copy (or rejects) exactly as before. Returned, not awaited:
        // its outcome is the request's outcome, never this catch's.
        return apiClient.request({
          ...config,
          timeout: DROPPED_RETRY_TIMEOUT_MS,
          [DROPPED_RETRY_FLAG]: true,
        } as InternalAxiosRequestConfig);
      }
      const hit = await cacheFor(accountId).get(key);
      if (!hit) return Promise.reject(error);
      tagFromCache(hit.data, hit.at);
      return {
        data: hit.data,
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        request: undefined,
        fromCache: { at: hit.at },
      };
    } catch (e) {
      devLog('could not read the cache', e);
      return Promise.reject(error);
    }
  },
);

export default apiClient;
