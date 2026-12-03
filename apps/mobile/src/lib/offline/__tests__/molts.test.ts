/**
 * Molts through the offline outbox (Tarantuverse mobile, offline mode Task 9).
 *
 * Same harness as logs.test.ts (Task 7): the real axios instance and
 * interceptors and the real molt helpers in src/lib/inverts.ts run; only the
 * transport (a fake adapter) and AsyncStorage (an in-memory map) are fake.
 */
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

// babel-preset-expo turns process.env.EXPO_PUBLIC_* into this ESM module, which
// jest doesn't transform. Same values, plain CommonJS.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const mockStore = new Map<string, string>();
const mockFail = { outboxWrite: false };
jest.mock('@react-native-async-storage/async-storage', () => {
  const api = {
    getItem: jest.fn(async (k: string) => (mockStore.has(k) ? (mockStore.get(k) as string) : null)),
    setItem: jest.fn(async (k: string, v: string) => {
      if (mockFail.outboxWrite && k.startsWith('offline_outbox_v1')) throw new Error('disk full');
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

const mockAppState: { listener: ((s: string) => void) | null } = { listener: null };
jest.mock(
  'react-native',
  () => ({
    AppState: {
      addEventListener: (_: string, fn: (s: string) => void) => {
        mockAppState.listener = fn;
        return { remove: () => (mockAppState.listener = null) };
      },
    },
  }),
  { virtual: true },
);

import { apiClient, API_BASE, setSimulateOffline } from '../../../services/api';
import { createInvertMolt, createTarantulaMolt } from '../../inverts';
import { tvOutbox, NotSavedError, OUTBOX_POST_TIMEOUT_MS } from '../logs';
import { flushOutbox } from '../flushTriggers';
import { createAttemptIds } from '../attempts';
import {
  QUEUED_TOAST,
  WAITING_TO_SEND,
  afterMoltSave,
  diedOfferPromised,
  describeEntry,
  isFedWhilePending,
  pendingFeedingTag,
  waitingRowsFor,
} from '../pending';
import type { OutboxEntry } from '../outbox';

const A = '3f2b8c1e-1111-4222-8333-444455556666';
const USER_A = { id: 'user-a', username: 'a' };

type Reply = { status: number; data: unknown } | 'network' | 'timeout';
/** Replies by "METHOD path"; a function sees the parsed body. */
let replies: Record<string, Reply | ((body: any) => Reply)> = {};
type Call = { method: string; path: string; body: any; timeout: number | undefined; auth: string | undefined };
const calls: Call[] = [];

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const path = String(config.url).replace(API_BASE, '').split('?')[0];
  const method = String(config.method).toUpperCase();
  const body = typeof config.data === 'string' && config.data ? JSON.parse(config.data) : config.data;
  calls.push({ method, path, body, timeout: config.timeout, auth: config.headers?.Authorization as string | undefined });
  const found = replies[`${method} ${path}`];
  const r = (typeof found === 'function' ? found(body) : found) ?? { status: 404, data: { detail: 'Not Found' } };
  if (r === 'network') throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config);
  if (r === 'timeout') throw new AxiosError('timeout of 8000ms exceeded', AxiosError.ECONNABORTED, config);
  const response = { data: r.data, status: r.status, statusText: String(r.status), headers: {}, config };
  if (r.status >= 200 && r.status < 300) return response;
  throw new AxiosError(`Request failed with status code ${r.status}`, AxiosError.ERR_BAD_RESPONSE, config, null, response);
};

const signIn = (user: { id: string } | null, token = 'tok') => {
  if (user) {
    mockStore.set('user', JSON.stringify(user));
    mockStore.set('auth_token', token);
  } else {
    mockStore.delete('user');
    mockStore.delete('auth_token');
  }
};

const posts = () => calls.filter((c) => c.method === 'POST');

/** A fake molt server: one row per client_id, a replay returns the first row with 200. */
function moltServer() {
  const rows = new Map<string, { id: string; molted_at: string }>();
  let n = 0;
  const handler = (body: any): Reply => {
    const cid = body?.client_id;
    if (cid && rows.has(cid)) return { status: 200, data: rows.get(cid) };
    const row = { id: `molt-${++n}`, molted_at: body?.molted_at };
    if (cid) rows.set(cid, row);
    return { status: 201, data: row };
  };
  return { rows, handler, count: () => n };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** What the molt form sends: the day the keeper picked, at local noon. */
const FORM_MOLT = {
  molted_at: '2026-11-28T12:00:00.000Z',
  notes: 'Molt #4\n\nLooks great',
  premolt_started_at: null,
  leg_span_before: null,
  leg_span_after: 4.5,
  weight_before: null,
  weight_after: null,
  outcome: null,
  complication_notes: null,
  is_ultimate: false,
};

beforeAll(() => {
  apiClient.defaults.adapter = adapter;
});

beforeEach(async () => {
  jest.useRealTimers();
  mockStore.clear();
  mockFail.outboxWrite = false;
  replies = {};
  calls.length = 0;
  await setSimulateOffline(false);
  signIn(USER_A);
});

describe('molt create helpers', () => {
  test('online molt posts immediately, with client_id', async () => {
    const server = moltServer();
    replies[`POST /inverts/${A}/molts`] = server.handler;

    const res = await createInvertMolt('tarantula', A, FORM_MOLT);

    expect(res.queued).toBe(false);
    expect(res.log).toEqual({ id: 'molt-1', molted_at: FORM_MOLT.molted_at });
    expect(posts()).toHaveLength(1);
    // Today's body plus a client_id, nothing else.
    const { client_id, ...rest } = posts()[0].body;
    expect(rest).toEqual(FORM_MOLT);
    expect(client_id).toMatch(UUID);
    expect(posts()[0].timeout).toBe(OUTBOX_POST_TIMEOUT_MS);
    expect(await tvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('online legacy tarantula molt posts immediately, with client_id', async () => {
    const server = moltServer();
    replies[`POST /tarantulas/${A}/molts`] = server.handler;
    const body = { molted_at: '2026-11-28T15:30:00.000Z', outcome: null, complication_notes: null, notes: 'ok' };

    const res = await createTarantulaMolt(A, body);

    expect(res.queued).toBe(false);
    expect(res.log).toEqual({ id: 'molt-1', molted_at: body.molted_at });
    const { client_id, ...rest } = posts()[0].body;
    expect(rest).toEqual(body);
    expect(client_id).toMatch(UUID);
  });

  test('offline molt queues', async () => {
    replies[`POST /inverts/${A}/molts`] = 'network';

    const res = await createInvertMolt('tarantula', A, FORM_MOLT);

    expect(res).toEqual({ queued: true, log: null });
    const waiting = await tvOutbox.list(USER_A.id);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      id: posts()[0].body.client_id, // the id sent IS the entry id
      accountId: USER_A.id,
      app: 'tv',
      mutationKey: ['molt', 'create'],
      animalId: A,
      variables: { path: `/inverts/${A}/molts`, body: { ...FORM_MOLT, client_id: posts()[0].body.client_id } },
    });
    // The legacy tarantula form queues on its own route.
    replies[`POST /tarantulas/${A}/molts`] = 'timeout';
    expect((await createTarantulaMolt(A, { molted_at: '2026-11-28T15:30:00.000Z' })).queued).toBe(true);
    const all = await tvOutbox.list(USER_A.id);
    expect(all.map((e) => e.variables.path)).toEqual([`/inverts/${A}/molts`, `/tarantulas/${A}/molts`]);
    expect(all.every((e) => e.mutationKey[0] === 'molt')).toBe(true);
  });

  test('a molt server refusal behaves as before: it throws and nothing is queued', async () => {
    replies[`POST /inverts/${A}/molts`] = { status: 409, data: { detail: 'This animal has died.' } };
    await expect(createInvertMolt('tarantula', A, FORM_MOLT)).rejects.toMatchObject({ response: { status: 409 } });
    replies[`POST /tarantulas/${A}/molts`] = { status: 422, data: { detail: 'bad' } };
    await expect(createTarantulaMolt(A, { molted_at: 'x' })).rejects.toMatchObject({ response: { status: 422 } });
    expect(await tvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('a molt the phone cannot store says it was NOT saved', async () => {
    replies[`POST /inverts/${A}/molts`] = 'network';
    mockFail.outboxWrite = true;
    await expect(createInvertMolt('tarantula', A, FORM_MOLT)).rejects.toBeInstanceOf(NotSavedError);
  });

  test('the queued molt body carries the tap time, and a late send keeps it', async () => {
    replies[`POST /inverts/${A}/molts`] = 'network';
    await createInvertMolt('tarantula', A, FORM_MOLT);
    const [entry] = await tvOutbox.list(USER_A.id);
    expect(entry.variables.body.molted_at).toBe(FORM_MOLT.molted_at);

    // Sent days later: the server gets the molt day the keeper picked.
    const server = moltServer();
    replies[`POST /inverts/${A}/molts`] = server.handler;
    expect((await flushOutbox())?.sent).toBe(1);
    expect(posts().at(-1)!.body.molted_at).toBe(FORM_MOLT.molted_at);
    expect(posts().at(-1)!.body.client_id).toBe(entry.id);
    expect(await tvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('one save attempt keeps one client_id: a double tap leaves one molt', async () => {
    const server = moltServer();
    // The first press reached the server but timed out on the phone.
    replies[`POST /inverts/${A}/molts`] = (body) => {
      server.handler(body);
      return 'timeout';
    };
    const form = createAttemptIds({ reuseMs: Infinity });
    const r1 = await createInvertMolt('tarantula', A, FORM_MOLT, { clientId: form.idFor('form') });
    form.settle('form');
    expect(r1.queued).toBe(true);
    replies[`POST /inverts/${A}/molts`] = server.handler;
    const r2 = await createInvertMolt('tarantula', A, FORM_MOLT, { clientId: form.idFor('form') });
    expect(r2.queued).toBe(false);
    expect(new Set(posts().map((c) => c.body.client_id)).size).toBe(1);
    // The queued copy replays to the same row.
    expect((await flushOutbox())?.sent).toBe(1);
    expect(server.count()).toBe(1);
  });
});

describe('waiting molts on screen', () => {
  const entry = (over: Partial<OutboxEntry>): OutboxEntry => ({
    id: 'e1',
    accountId: USER_A.id,
    app: 'tv',
    mutationKey: ['molt', 'create'],
    animalId: A,
    variables: { path: `/inverts/${A}/molts`, body: { molted_at: '2026-11-28T12:00:00.000Z', notes: '  Molt #4  ', client_id: 'e1' } },
    createdAt: 1000,
    attempts: 0,
    nextTryAt: 0,
    ...over,
  });

  test('pending molt shows Waiting to send', () => {
    const fed = entry({
      id: 'f1',
      mutationKey: ['feeding', 'create'],
      variables: { path: `/inverts/${A}/feedings`, body: { fed_at: '2026-11-29T12:00:00.000Z', accepted: true } },
      createdAt: 2000,
    });
    const other = entry({ id: 'x1', animalId: 'someone-else' });
    const rows = waitingRowsFor(A, [entry({}), fed, other]);

    expect(rows).toEqual([
      { id: 'f1', kind: 'feeding', at: '2026-11-29T12:00:00.000Z', title: 'Fed · waiting to send', trailing: WAITING_TO_SEND, note: undefined },
      // A plain row: the molt day the keeper picked, the queued note, nothing worked out on the phone.
      { id: 'e1', kind: 'molt', at: '2026-11-28T12:00:00.000Z', title: 'Molted', trailing: WAITING_TO_SEND, note: 'Molt #4' },
    ]);
    expect(WAITING_TO_SEND).toBe('Waiting to send');
  });

  test('a waiting molt is never a meal and changes no badge', () => {
    const pending = [entry({})];
    expect(isFedWhilePending(A, pending)).toBe(false);
    expect(pendingFeedingTag(A, pending)).toBeNull();
    expect(describeEntry(entry({}), 'Rosie')).toMatch(/^Rosie · Molt · /);
  });

  test('the "Died in molt" note promises the offer only when it can be made', () => {
    expect(diedOfferPromised({ isEdit: false, keeper: true, offline: false })).toBe(true);
    expect(diedOfferPromised({ isEdit: false, keeper: true, offline: true })).toBe(false);
    expect(diedOfferPromised({ isEdit: true, keeper: true, offline: false })).toBe(false);
    expect(diedOfferPromised({ isEdit: false, keeper: false, offline: false })).toBe(false);
  });

  test('a queued molt skips the after-save prompts and says the photo is not available offline', () => {
    const ALL = { photo: true, card: true, died: true, review: true };
    const NONE = { photo: false, card: false, died: false, review: false };
    // Online: every after-save step stays on (each is still gated by its own rule on the screen).
    expect(afterMoltSave(false, true)).toEqual({ prompts: ALL, photoUnavailable: false });
    expect(afterMoltSave(false, false)).toEqual({ prompts: ALL, photoUnavailable: false });
    // Queued: no photo prompt, no card, no died offer, no review prompt; "Not available
    // offline" for the photo only when the photo step would have been offered.
    expect(afterMoltSave(true, true)).toEqual({ prompts: NONE, photoUnavailable: true });
    expect(afterMoltSave(true, false)).toEqual({ prompts: NONE, photoUnavailable: false });
    expect(QUEUED_TOAST).toBe("Saved on this phone · sends when you're back online");
  });
});
