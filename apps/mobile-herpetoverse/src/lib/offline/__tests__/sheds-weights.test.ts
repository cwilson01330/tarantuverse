/**
 * Sheds and weigh-ins through the offline outbox (Herpetoverse mobile,
 * offline mode Task 9).
 *
 * Same harness as logs.test.ts (Task 8): the real axios instance and
 * interceptors and the real createShed / createWeightLog helpers in
 * src/lib/animals.ts run; only the transport (a fake adapter) and
 * AsyncStorage (an in-memory map) are fake.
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
import { createShed, createWeightLog } from '../../animals';
import { hvOutbox, NotSavedError, OUTBOX_POST_TIMEOUT_MS } from '../logs';
import { flushOutbox } from '../flushTriggers';
import { createAttemptIds } from '../attempts';
import {
  WAITING_TO_SEND,
  describeEntry,
  isFedWhilePending,
  pendingFeedingTag,
  shedReviewPrompt,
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
    mockStore.set('hv_user', JSON.stringify(user));
    mockStore.set('hv_token', token);
  } else {
    mockStore.delete('hv_user');
    mockStore.delete('hv_token');
  }
};

const posts = () => calls.filter((c) => c.method === 'POST');
const shedPath = (id: string) => `/animals/${id}/sheds`;
const weightPath = (id: string) => `/animals/${id}/weight-logs`;

/** A fake log server: one row per client_id, a replay returns the first row with 200. */
function logServer() {
  const rows = new Map<string, Record<string, unknown>>();
  let n = 0;
  const handler = (body: any): Reply => {
    const cid = body?.client_id;
    if (cid && rows.has(cid)) return { status: 200, data: rows.get(cid) };
    const row = { id: `row-${++n}`, ...body };
    if (cid) rows.set(cid, row);
    return { status: 201, data: row };
  };
  return { rows, handler, count: () => n };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** What the forms send: the day the keeper typed, at local noon (dateToISO). */
const FORM_SHED = {
  shed_at: '2026-11-28T12:00:00.000Z',
  is_complete_shed: true,
  has_retained_shed: false,
  retained_shed_notes: null,
  notes: 'Clean shed',
};
const FORM_WEIGHT = {
  weighed_at: '2026-11-27T12:00:00.000Z',
  weight_g: 412,
  context: 'routine' as const,
  notes: null,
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

describe('sheds', () => {
  test('online shed posts immediately, with client_id', async () => {
    const server = logServer();
    replies[`POST ${shedPath(A)}`] = server.handler;

    const res = await createShed(A, FORM_SHED);

    expect(res.queued).toBe(false);
    expect(res.log).toMatchObject({ id: 'row-1', shed_at: FORM_SHED.shed_at });
    expect(posts()).toHaveLength(1);
    const { client_id, ...rest } = posts()[0].body;
    expect(rest).toEqual(FORM_SHED);
    expect(client_id).toMatch(UUID);
    expect(posts()[0].timeout).toBe(OUTBOX_POST_TIMEOUT_MS);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('offline shed queues', async () => {
    replies[`POST ${shedPath(A)}`] = 'network';

    const res = await createShed(A, FORM_SHED);

    expect(res).toEqual({ queued: true, log: null });
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      id: posts()[0].body.client_id,
      accountId: USER_A.id,
      app: 'hv',
      mutationKey: ['shed', 'create'],
      animalId: A,
      variables: { path: shedPath(A), body: { ...FORM_SHED, client_id: posts()[0].body.client_id } },
    });
    // A timeout and a 503 queue too.
    replies[`POST ${shedPath(A)}`] = 'timeout';
    expect((await createShed(A, FORM_SHED)).queued).toBe(true);
    replies[`POST ${shedPath(A)}`] = { status: 503, data: {} };
    expect((await createShed(A, FORM_SHED)).queued).toBe(true);
  });

  test('a shed server refusal behaves as before: it throws and nothing is queued', async () => {
    replies[`POST ${shedPath(A)}`] = { status: 409, data: { detail: 'This animal has died.' } };
    await expect(createShed(A, FORM_SHED)).rejects.toMatchObject({ response: { status: 409 } });
    replies[`POST ${shedPath(A)}`] = { status: 401, data: {} };
    await expect(createShed(A, FORM_SHED)).rejects.toMatchObject({ response: { status: 401 } });
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('the queued shed body carries the tap time, and a late send keeps it', async () => {
    replies[`POST ${shedPath(A)}`] = 'network';
    await createShed(A, FORM_SHED);
    const [entry] = await hvOutbox.list(USER_A.id);
    expect(entry.variables.body.shed_at).toBe(FORM_SHED.shed_at);

    const server = logServer();
    replies[`POST ${shedPath(A)}`] = server.handler;
    expect((await flushOutbox())?.sent).toBe(1);
    expect(posts().at(-1)!.body).toEqual({ ...FORM_SHED, client_id: entry.id });
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('one save attempt keeps one client_id: a double tap leaves one shed', async () => {
    const server = logServer();
    replies[`POST ${shedPath(A)}`] = (body) => {
      server.handler(body);
      return 'timeout';
    };
    const form = createAttemptIds({ reuseMs: Infinity });
    expect((await createShed(A, FORM_SHED, { clientId: form.idFor('form') })).queued).toBe(true);
    form.settle('form');
    replies[`POST ${shedPath(A)}`] = server.handler;
    expect((await createShed(A, FORM_SHED, { clientId: form.idFor('form') })).queued).toBe(false);
    expect(new Set(posts().map((c) => c.body.client_id)).size).toBe(1);
    expect((await flushOutbox())?.sent).toBe(1);
    expect(server.count()).toBe(1);
  });
});

describe('weigh-ins', () => {
  test('online weight posts immediately, with client_id', async () => {
    const server = logServer();
    replies[`POST ${weightPath(A)}`] = server.handler;

    const res = await createWeightLog(A, FORM_WEIGHT);

    expect(res.queued).toBe(false);
    expect(res.log).toMatchObject({ id: 'row-1', weighed_at: FORM_WEIGHT.weighed_at });
    const { client_id, ...rest } = posts()[0].body;
    expect(rest).toEqual(FORM_WEIGHT);
    expect(client_id).toMatch(UUID);
    expect(posts()[0].timeout).toBe(OUTBOX_POST_TIMEOUT_MS);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('offline weight queues', async () => {
    replies[`POST ${weightPath(A)}`] = 'network';

    const res = await createWeightLog(A, FORM_WEIGHT);

    expect(res).toEqual({ queued: true, log: null });
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      id: posts()[0].body.client_id,
      app: 'hv',
      mutationKey: ['weight', 'create'],
      animalId: A,
      variables: { path: weightPath(A), body: { ...FORM_WEIGHT, client_id: posts()[0].body.client_id } },
    });
    await setSimulateOffline(true);
    expect((await createWeightLog(A, FORM_WEIGHT)).queued).toBe(true);
  });

  test('a weight server refusal behaves as before: it throws and nothing is queued', async () => {
    replies[`POST ${weightPath(A)}`] = { status: 422, data: { detail: 'weight_g must be greater than 0' } };
    await expect(createWeightLog(A, FORM_WEIGHT)).rejects.toMatchObject({ response: { status: 422 } });
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('a weigh-in the phone cannot store says it was NOT saved', async () => {
    replies[`POST ${weightPath(A)}`] = 'network';
    mockFail.outboxWrite = true;
    const err = await createWeightLog(A, FORM_WEIGHT).catch((e) => e);
    expect(err).toBeInstanceOf(NotSavedError);
    expect(err.message).toMatch(/not saved/i);
  });

  test('the queued weight body carries the tap time, and a late send keeps it', async () => {
    replies[`POST ${weightPath(A)}`] = 'network';
    await createWeightLog(A, FORM_WEIGHT);
    const [entry] = await hvOutbox.list(USER_A.id);
    expect(entry.variables.body.weighed_at).toBe(FORM_WEIGHT.weighed_at);

    const server = logServer();
    replies[`POST ${weightPath(A)}`] = server.handler;
    expect((await flushOutbox())?.sent).toBe(1);
    expect(posts().at(-1)!.body).toEqual({ ...FORM_WEIGHT, client_id: entry.id });
  });
});

describe('waiting sheds and weigh-ins on screen', () => {
  const entry = (over: Partial<OutboxEntry>): OutboxEntry => ({
    id: 'e1',
    accountId: USER_A.id,
    app: 'hv',
    mutationKey: ['shed', 'create'],
    animalId: A,
    variables: { path: shedPath(A), body: { ...FORM_SHED, notes: '  Clean shed  ', client_id: 'e1' } },
    createdAt: 1000,
    attempts: 0,
    nextTryAt: 0,
    ...over,
  });

  test('pending shed and weight show Waiting to send', () => {
    const weight = entry({
      id: 'w1',
      mutationKey: ['weight', 'create'],
      variables: { path: weightPath(A), body: { ...FORM_WEIGHT, weight_g: 1412.4, client_id: 'w1' } },
      createdAt: 3000,
    });
    const retained = entry({
      id: 's2',
      variables: { path: shedPath(A), body: { shed_at: '2026-11-29T12:00:00.000Z', is_complete_shed: false, has_retained_shed: true, notes: null } },
      createdAt: 2000,
    });
    const fed = entry({
      id: 'f1',
      mutationKey: ['feeding', 'create'],
      variables: { path: `/animals/${A}/feedings`, body: { fed_at: '2026-11-30T12:00:00.000Z', accepted: false } },
      createdAt: 4000,
    });
    const other = entry({ id: 'x1', animalId: 'someone-else' });

    const rows = waitingRowsFor(A, [entry({}), retained, weight, fed, other]);

    expect(rows.map((r) => r.id)).toEqual(['f1', 'w1', 's2', 'e1']); // newest logged first
    expect(rows.every((r) => r.trailing === WAITING_TO_SEND)).toBe(true);
    expect(WAITING_TO_SEND).toBe('Waiting to send');
    expect(rows[0]).toEqual({ id: 'f1', kind: 'feeding', at: '2026-11-30T12:00:00.000Z', title: 'Refused · waiting to send', trailing: WAITING_TO_SEND, note: undefined });
    // The grams the keeper typed; no change against the last weigh-in is worked out on the phone.
    expect(rows[1]).toEqual({ id: 'w1', kind: 'weight', at: FORM_WEIGHT.weighed_at, title: `Weighed ${(1412).toLocaleString()} g`, trailing: WAITING_TO_SEND, note: undefined });
    expect(rows[2]).toMatchObject({ kind: 'shed', at: '2026-11-29T12:00:00.000Z', title: 'Shed — retained pieces' });
    expect(rows[3]).toEqual({ id: 'e1', kind: 'shed', at: FORM_SHED.shed_at, title: 'Shed complete', trailing: WAITING_TO_SEND, note: 'Clean shed' });
  });

  test('a waiting shed or weigh-in is never a meal', () => {
    const weight = entry({ id: 'w1', mutationKey: ['weight', 'create'], variables: { path: weightPath(A), body: { ...FORM_WEIGHT } } });
    const pending = [entry({}), weight];
    expect(isFedWhilePending(A, pending)).toBe(false);
    expect(pendingFeedingTag(A, pending)).toBeNull();
    expect(describeEntry(entry({}), 'Noodle')).toMatch(/^Noodle · Shed · /);
    expect(describeEntry(weight, 'Noodle')).toMatch(/^Noodle · Weight · /);
  });

  test('a queued shed skips the review prompt; a shed saved on the server asks', () => {
    expect(shedReviewPrompt({ isEdit: false, queued: false })).toBe(true);
    expect(shedReviewPrompt({ isEdit: false, queued: true })).toBe(false);
    expect(shedReviewPrompt({ isEdit: true, queued: false })).toBe(false);
  });
});
