/**
 * Feedings through the offline outbox (Herpetoverse mobile, offline mode
 * Task 8; the same test names as Tarantuverse's Task 7 file).
 *
 * The real axios instance and interceptors run (src/services/api.ts) and the
 * real feeding helpers in src/lib/animals.ts; only the transport (a fake
 * adapter) and AsyncStorage (an in-memory map) are fake. Review focus 1: a
 * keeper with a connection gets today's request plus a client_id and nothing
 * else, so `online create posts immediately` comes first.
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
import { bulkFeedAnimals, createFeeding, quickFeedAnimal } from '../../animals';
import { queueLog, queueBulkFeedings, hvOutbox, NotSavedError, notifyQueued, OUTBOX_POST_TIMEOUT_MS } from '../logs';
import {
  flushOutbox,
  flushForSignedInUser,
  startOutboxFlushTriggers,
  deleteAccountWithOutbox,
  FLUSH_DEBOUNCE_MS,
  reminderAlreadyLogged,
} from '../flushTriggers';
import { outboxEvents, OUTBOX_SENT } from '../events';
import { createAttemptIds } from '../attempts';
import {
  FED_WAITING,
  QUEUED_TOAST,
  REFUSED_WAITING,
  entryLabel,
  quickFedAllowed,
  describeEntry,
  isFedWhilePending,
  pendingFeedingTag,
  rejectedNoticeTitle,
} from '../pending';
import type { OutboxEntry } from '../outbox';

const A = '3f2b8c1e-1111-4222-8333-444455556666';
const B = '3f2b8c1e-2222-4222-8333-444455556666';
const C = '3f2b8c1e-3333-4222-8333-444455556666';
const USER_A = { id: 'user-a', username: 'a' };
const USER_B = { id: 'user-b', username: 'b' };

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

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((r) => setTimeout(r, 0));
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
const feedPath = (id: string) => `/animals/${id}/feedings`;

/** A fake feeding server: one row per client_id, a replay returns the first row. */
function feedingServer() {
  const rows = new Map<string, { id: string; animal: string; accepted: boolean }>();
  let n = 0;
  const handler = (animal: string) => (body: any): Reply => {
    const cid = body?.client_id;
    if (cid && rows.has(cid)) {
      const row = rows.get(cid)!;
      if (row.animal !== animal) {
        return { status: 409, data: { detail: 'This entry was already saved for a different animal.', code: 'client_id_conflict' } };
      }
      return { status: 200, data: row };
    }
    const row = { id: `row-${++n}`, animal, accepted: body?.accepted !== false };
    if (cid) rows.set(cid, row);
    return { status: 201, data: row };
  };
  return { rows, handler, count: () => n };
}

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

describe('queueLog', () => {
  test('online create posts immediately', async () => {
    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);

    // Through the real helper the screens call.
    const res = await createFeeding(A, { fed_at: '2026-12-02T10:00:00.000Z', accepted: true });

    expect(res.queued).toBe(false);
    if (res.queued) throw new Error('unreachable');
    expect(res.log).toEqual({ id: 'row-1', animal: A, accepted: true });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].path).toBe(feedPath(A));
    // Today's body, plus a client_id. Nothing else changes.
    const { client_id, ...rest } = posts()[0].body;
    expect(rest).toEqual({ fed_at: '2026-12-02T10:00:00.000Z', accepted: true });
    expect(client_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(posts()[0].timeout).toBe(OUTBOX_POST_TIMEOUT_MS);
    expect(OUTBOX_POST_TIMEOUT_MS).toBe(8000);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('online quick-feed sends only { client_id } and gets the row back', async () => {
    const server = feedingServer();
    replies[`POST /animals/${A}/quick-feed`] = server.handler(A);

    const res = await quickFeedAnimal(A);

    expect(res.queued).toBe(false);
    if (res.queued) throw new Error('unreachable');
    expect(res.log).toEqual({ id: 'row-1', animal: A, accepted: true });
    expect(posts()).toHaveLength(1);
    expect(Object.keys(posts()[0].body)).toEqual(['client_id']);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('GETs keep the 30 s timeout', async () => {
    replies['GET /animals/'] = { status: 200, data: [] };
    await apiClient.get('/animals/');
    expect(calls[0].timeout).toBe(30000);
  });

  test('offline create queues and toasts', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    const changed = jest.fn();
    const off = outboxEvents.on('outbox:changed', changed);

    const res = await createFeeding(A, { fed_at: '2026-12-02T10:00:00.000Z', accepted: false });
    off();

    expect(res.queued).toBe(true);
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      id: posts()[0].body.client_id, // the id sent IS the entry id
      accountId: USER_A.id,
      app: 'hv',
      mutationKey: ['feeding', 'create'],
      animalId: A,
      variables: {
        path: feedPath(A),
        body: { fed_at: '2026-12-02T10:00:00.000Z', accepted: false, client_id: posts()[0].body.client_id },
      },
    });
    expect(changed).toHaveBeenCalled();

    const show = jest.fn();
    notifyQueued(res, show);
    expect(show).toHaveBeenCalledWith("Saved on this phone · sends when you're back online");
    expect(QUEUED_TOAST).toBe("Saved on this phone · sends when you're back online");
    // An online save shows nothing new.
    const show2 = jest.fn();
    notifyQueued({ queued: false }, show2);
    expect(show2).not.toHaveBeenCalled();
  });

  test('offline quick-feed queues on the quick-feed route with its client_id', async () => {
    replies[`POST /animals/${A}/quick-feed`] = 'network';
    const res = await quickFeedAnimal(A);
    expect(res.queued).toBe(true);
    const [e] = await hvOutbox.list(USER_A.id);
    // Only the QUEUED entry carries the tap time; the request that failed did not.
    expect(Object.keys(posts()[0].body)).toEqual(['client_id']);
    expect(e.variables).toEqual({
      path: `/animals/${A}/quick-feed`,
      body: { client_id: posts()[0].body.client_id, fed_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) },
    });
    // No `accepted` in the body: quick-feed is accepted by definition.
    expect(isFedWhilePending(A, [e])).toBe(true);
  });

  test('a queued quick-feed is sent with the time of the tap, not the time it was flushed', async () => {
    replies[`POST /animals/${A}/quick-feed`] = 'network';
    const tapped = Date.now();
    await quickFeedAnimal(A);
    const [e] = await hvOutbox.list(USER_A.id);
    const body = (e.variables as unknown as { body: { fed_at: string } }).body;
    expect(Math.abs(new Date(body.fed_at).getTime() - tapped)).toBeLessThan(5000);
    const sentBodies: Array<Record<string, unknown>> = [];
    replies[`POST /animals/${A}/quick-feed`] = (b) => {
      sentBodies.push(b as Record<string, unknown>);
      return { status: 201, data: { id: 'row-1' } };
    };
    expect((await flushOutbox())?.sent).toBe(1);
    expect(sentBodies[0]).toEqual({ client_id: e.id, fed_at: body.fed_at });
  });

  test('a timeout, a 503 and Simulate offline all queue', async () => {
    replies[`POST ${feedPath(A)}`] = 'timeout';
    expect((await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true })).queued).toBe(true);
    replies[`POST ${feedPath(A)}`] = { status: 503, data: {} };
    expect((await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true })).queued).toBe(true);
    await setSimulateOffline(true);
    expect((await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true })).queued).toBe(true);
    expect(await hvOutbox.list(USER_A.id)).toHaveLength(3);
  });

  test('a server refusal behaves exactly as today: it throws and nothing is queued', async () => {
    replies[`POST ${feedPath(A)}`] = { status: 409, data: { detail: 'This animal has died.' } };
    await expect(createFeeding(A, { fed_at: 'x', accepted: true })).rejects.toMatchObject({
      response: { status: 409 },
    });
    replies[`POST ${feedPath(A)}`] = { status: 401, data: {} };
    await expect(queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true })).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('a failed save on the phone says the entry was NOT saved', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    mockFail.outboxWrite = true;
    const err = await createFeeding(A, { fed_at: 'x', accepted: true }).catch((e) => e);
    expect(err).toBeInstanceOf(NotSavedError);
    expect(err.message).toMatch(/not saved/i);
  });

  test('a second tap reuses the client_id and gets the first row', async () => {
    const server = feedingServer();
    replies[`POST /animals/${A}/quick-feed`] = server.handler(A);
    let t = 1_000_000;
    const attempts = createAttemptIds({ now: () => t });

    // Two presses of the same button, 6 seconds apart (the production double).
    const first = attempts.idFor(`${A}|fed`);
    const r1 = await quickFeedAnimal(A, { clientId: first });
    attempts.settle(`${A}|fed`);
    t += 6000;
    const second = attempts.idFor(`${A}|fed`);
    const r2 = await quickFeedAnimal(A, { clientId: second });

    expect(second).toBe(first);
    expect(posts().map((c) => c.body.client_id)).toEqual([first, first]);
    expect(r2).toEqual(r1);
    expect(server.count()).toBe(1);
    // Refused is a different feeding, and a press long after is a new one.
    expect(attempts.idFor(`${A}|refused`)).not.toBe(first);
    t += 10 * 60 * 1000;
    expect(attempts.idFor(`${A}|fed`)).not.toBe(first);
    // A form keeps its id for every retry.
    const form = createAttemptIds({ reuseMs: Infinity, now: () => t });
    const f1 = form.idFor('form');
    form.settle('form');
    t += 60 * 60 * 1000;
    expect(form.idFor('form')).toBe(f1);
  });

  test('a press while the first save is still in flight reuses the id', () => {
    const attempts = createAttemptIds();
    const a = attempts.idFor('k');
    expect(attempts.idFor('k')).toBe(a);
  });
});

describe('Feeding Day bulk', () => {
  test('online bulk is unchanged plus client_ids', async () => {
    replies['POST /animals/bulk-feedings'] = { status: 200, data: { created_count: 2, created_ids: [A, B], skipped: [], resumed_ids: [] } };
    const res = await bulkFeedAnimals({ animal_ids: [A, B], accepted: true, food_type: 'F/T mouse', notes: undefined });

    expect(res.queued).toBe(false);
    if (res.queued) throw new Error('unreachable');
    expect(res.result.created_count).toBe(2);
    expect(posts()).toHaveLength(1);
    const { client_ids, ...rest } = posts()[0].body;
    expect(rest).toEqual({ animal_ids: [A, B], accepted: true, food_type: 'F/T mouse' });
    expect(Object.keys(client_ids).sort()).toEqual([A, B].sort());
    expect(client_ids[A]).not.toBe(client_ids[B]);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
  });

  test('queued bulk splits per animal', async () => {
    replies['POST /animals/bulk-feedings'] = 'network';
    const ids = { [A]: 'aaaaaaaa-0000-4000-8000-000000000001', [B]: 'aaaaaaaa-0000-4000-8000-000000000002', [C]: 'aaaaaaaa-0000-4000-8000-000000000003' };
    const res = await bulkFeedAnimals({ animal_ids: [A, B, C], accepted: false, food_type: 'Dubia' }, { clientIds: ids });

    expect(res.queued).toBe(true);
    if (!res.queued) throw new Error('unreachable');
    expect(res.queuedIds).toEqual([A, B, C]);
    expect(res.notSavedIds).toEqual([]);
    // The failed bulk carried these same ids, so a bulk that did reach the server replays cleanly.
    expect(posts()[0].body.client_ids).toEqual(ids);
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting.map((e) => [e.animalId, e.id, e.variables.path])).toEqual([
      [A, ids[A], feedPath(A)],
      [B, ids[B], feedPath(B)],
      [C, ids[C], feedPath(C)],
    ]);
    for (const e of waiting) {
      expect(e.variables.body).toEqual({ fed_at: expect.any(String), accepted: false, food_type: 'Dubia', client_id: e.id });
      expect(e.mutationKey).toEqual(['feeding', 'create']);
      expect(e.app).toBe('hv');
    }
    // One fed_at for the whole batch: the moment it was logged, not when it sends.
    expect(new Set(waiting.map((e) => e.variables.body.fed_at)).size).toBe(1);

    // Back online: one animal has died meanwhile. It fails alone; the rest save.
    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    replies[`POST ${feedPath(B)}`] = { status: 409, data: { detail: 'This animal has died. New logs are closed.' } };
    replies[`POST ${feedPath(C)}`] = server.handler(C);
    const out = await flushOutbox();
    expect(out).toEqual({ sent: 2, rejected: 1, held: false });
    const rejected = await hvOutbox.rejected(USER_A.id);
    expect(rejected.map((r) => [r.animalId, r.message])).toEqual([[B, 'This animal has died. New logs are closed.']]);
    expect(rejectedNoticeTitle(rejected.length)).toBe("1 entry couldn't be saved");
    expect(rejectedNoticeTitle(3)).toBe("3 entries couldn't be saved");
  });

  test('a split entry carries food size and quantity when the batch had them', async () => {
    replies['POST /animals/bulk-feedings'] = 'network';
    await queueBulkFeedings({ animal_ids: [A], accepted: true, food_type: 'F/T rat', food_size: 'small', quantity: 2, notes: 'ok' });
    const [e] = await hvOutbox.list(USER_A.id);
    expect(e.variables.body).toMatchObject({ accepted: true, food_type: 'F/T rat', food_size: 'small', quantity: 2, notes: 'ok' });
  });

  test('a bulk that reached the server but timed out replays to one row per animal', async () => {
    const server = feedingServer();
    // The server saves the batch, but the answer never arrives.
    replies['POST /animals/bulk-feedings'] = (body) => {
      for (const id of body.animal_ids) server.handler(id)({ client_id: body.client_ids[id], accepted: body.accepted });
      return 'timeout';
    };
    await bulkFeedAnimals({ animal_ids: [A, B], accepted: true });
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    replies[`POST ${feedPath(B)}`] = server.handler(B);
    expect(await flushOutbox()).toEqual({ sent: 2, rejected: 0, held: false });
    expect(server.count()).toBe(2);
  });

  test('a phone storage failure part-way reports which animals were not saved', async () => {
    replies['POST /animals/bulk-feedings'] = 'network';
    mockFail.outboxWrite = true;
    const res = await bulkFeedAnimals({ animal_ids: [A, B], accepted: true });
    expect(res.queued).toBe(true);
    if (!res.queued) throw new Error('unreachable');
    expect(res.queuedIds).toEqual([]);
    expect(res.notSavedIds).toEqual([A, B]);
  });
});

describe('waiting entries on screen', () => {
  const entry = (animalId: string, accepted: boolean | undefined, at = 1): OutboxEntry => ({
    id: `id-${animalId}-${String(accepted)}-${at}`,
    accountId: USER_A.id,
    app: 'hv',
    mutationKey: ['feeding', 'create'],
    animalId,
    variables: { path: feedPath(animalId), body: accepted === undefined ? { fed_at: 'x' } : { fed_at: 'x', accepted } },
    createdAt: at,
    attempts: 0,
    nextTryAt: 0,
  });

  test('pending accepted feeding hides due badge', () => {
    const pending = [entry(A, true), entry(B, false)];
    expect(isFedWhilePending(A, pending)).toBe(true);
    // A waiting refusal changes nothing about due dates.
    expect(isFedWhilePending(B, pending)).toBe(false);
    expect(isFedWhilePending(C, pending)).toBe(false);
    // accepted omitted = the server's default (and quick-feed), accepted.
    expect(isFedWhilePending(C, [entry(C, undefined)])).toBe(true);
    // A waiting shed or weigh-in is not a meal (Task 9 kinds).
    expect(isFedWhilePending(A, [{ ...entry(A, true), mutationKey: ['shed', 'create'] }])).toBe(false);
    expect(isFedWhilePending(A, [{ ...entry(A, true), mutationKey: ['weight', 'create'] }])).toBe(false);

    expect(pendingFeedingTag(A, pending)).toEqual({ label: 'Fed · waiting to send', fed: true });
    expect(pendingFeedingTag(B, pending)).toEqual({ label: 'Refused · waiting to send', fed: false });
    expect(pendingFeedingTag(C, pending)).toBeNull();
    expect(FED_WAITING).toBe('Fed · waiting to send');
    expect(REFUSED_WAITING).toBe('Refused · waiting to send');
  });

  test('the notice names each entry by what it was', () => {
    const fed = { ...entry(A, true), variables: { path: feedPath(A), body: { fed_at: '2026-12-02T12:00:00.000Z' } } };
    expect(describeEntry(fed, 'Noodle')).toMatch(/^Noodle · Fed · /);
    expect(describeEntry({ ...fed, variables: { path: 'x', body: { fed_at: '2026-12-02T12:00:00.000Z', accepted: false } } })).toMatch(/^Refused · /);
    expect(describeEntry({ ...fed, mutationKey: ['shed', 'create'], variables: { path: 'x', body: { shed_at: '2026-12-02T12:00:00.000Z' } } })).toMatch(/^Shed · /);
    expect(describeEntry({ ...fed, mutationKey: ['weight', 'create'], variables: { path: 'x', body: { weighed_at: '2026-12-02T12:00:00.000Z' } } })).toMatch(/^Weight · /);
  });
});

describe('flushing', () => {
  const queueOne = async (animal = A) => {
    replies[`POST ${feedPath(animal)}`] = 'network';
    await queueLog('feeding', animal, feedPath(animal), { fed_at: 'x', accepted: true });
  };

  test('sent flush emits outbox:sent', async () => {
    await queueOne();
    const sent = jest.fn();
    const off = outboxEvents.on(OUTBOX_SENT, sent);
    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);

    expect(await flushOutbox()).toEqual({ sent: 1, rejected: 0, held: false });
    expect(sent).toHaveBeenCalledTimes(1);
    // Flush posts carry the 8 s timeout and the entry's own client_id.
    const flushPost = posts()[posts().length - 1];
    expect(flushPost.timeout).toBe(8000);
    expect(flushPost.body.client_id).toBe(posts()[0].body.client_id);

    // Nothing waiting: no event.
    expect(await flushOutbox()).toEqual({ sent: 0, rejected: 0, held: false });
    expect(sent).toHaveBeenCalledTimes(1);
    off();
  });

  test('flush after timeout sends same client_id and leaves one row', async () => {
    const server = feedingServer();
    // Saved on the server, but the phone timed out waiting.
    replies[`POST ${feedPath(A)}`] = (body) => {
      server.handler(A)(body);
      return 'timeout';
    };
    expect((await createFeeding(A, { fed_at: 'x', accepted: true })).queued).toBe(true);
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    expect((await flushOutbox())?.sent).toBe(1);
    expect(server.count()).toBe(1);
  });

  test('a quick-feed that timed out replays to one row', async () => {
    const server = feedingServer();
    replies[`POST /animals/${A}/quick-feed`] = (body) => {
      server.handler(A)(body);
      return 'timeout';
    };
    expect((await quickFeedAnimal(A)).queued).toBe(true);
    replies[`POST /animals/${A}/quick-feed`] = server.handler(A);
    expect((await flushOutbox())?.sent).toBe(1);
    expect(server.count()).toBe(1);
  });

  test('signed out never flushes', async () => {
    await queueOne();
    calls.length = 0;
    signIn(null);
    expect(await flushOutbox()).toBeNull();
    expect(calls).toEqual([]);
  });

  test("another account signed in: the first account's entries are held, never sent", async () => {
    await queueOne();
    calls.length = 0;
    signIn(USER_B, 'tok-b');
    replies[`POST ${feedPath(A)}`] = { status: 201, data: {} };
    expect(await flushOutbox()).toEqual({ sent: 0, rejected: 0, held: false });
    expect(calls).toEqual([]);
    signIn(USER_A);
    expect((await flushOutbox())?.sent).toBe(1);
  });

  test('a 401 while flushing holds the entry', async () => {
    await queueOne();
    replies[`POST ${feedPath(A)}`] = { status: 401, data: { detail: 'expired' } };
    const out = await flushOutbox();
    expect(out?.held).toBe(true);
    // Held for that account, not dropped and not "couldn't be saved".
    expect(await hvOutbox.list(USER_A.id)).toHaveLength(1);
    expect(await hvOutbox.rejected(USER_A.id)).toEqual([]);
  });

  test('a 2xx triggers one debounced flush; the flush itself never triggers another', async () => {
    await queueOne();
    jest.useFakeTimers();
    const stop = startOutboxFlushTriggers();
    // App open flushes at once; it is offline right now, so the entry waits.
    await jest.advanceTimersByTimeAsync(0);
    calls.length = 0;

    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    replies['GET /auth/me'] = { status: 200, data: USER_A };
    // Let the backoff from the failed app-open attempt run out.
    await jest.advanceTimersByTimeAsync(60_000);
    calls.length = 0;
    await queueOne(B);
    replies[`POST ${feedPath(B)}`] = server.handler(B);
    calls.length = 0;

    await apiClient.get('/auth/me');
    await apiClient.get('/auth/me');
    await jest.advanceTimersByTimeAsync(FLUSH_DEBOUNCE_MS - 1);
    expect(posts()).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    await jest.advanceTimersByTimeAsync(0);
    // One flush for the two GETs, and its own 2xx answers start no other.
    expect(posts().map((c) => c.path)).toEqual([feedPath(B)]);
    await jest.advanceTimersByTimeAsync(FLUSH_DEBOUNCE_MS * 3);
    expect(posts()).toHaveLength(1);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    stop();
    jest.useRealTimers();
  });

  test('returning to the app flushes', async () => {
    const stop = startOutboxFlushTriggers();
    await settle();
    await queueOne();
    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    calls.length = 0;
    mockAppState.listener?.('active');
    await settle();
    await settle();
    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
    stop();
  });
});

describe('backed-off entries send when the connection returns', () => {
  /** An entry that already failed once, so it is waiting out its backoff. */
  const queueBackedOff = async (animal = A) => {
    replies[`POST ${feedPath(animal)}`] = 'network';
    await queueLog('feeding', animal, feedPath(animal), { fed_at: 'x', accepted: true });
    await flushOutbox(); // still offline: attempts 1, nextTryAt 30 s ahead
    const [e] = await hvOutbox.list(USER_A.id);
    expect(e.attempts).toBe(1);
    expect(e.nextTryAt).toBeGreaterThan(Date.now());
  };

  test('entry in backoff sends on the next 2xx', async () => {
    await queueBackedOff();
    jest.useFakeTimers();
    const stop = startOutboxFlushTriggers();
    await jest.advanceTimersByTimeAsync(0);
    const server = feedingServer();
    replies[`POST ${feedPath(A)}`] = server.handler(A);
    replies['GET /auth/me'] = { status: 200, data: USER_A };
    calls.length = 0;
    await apiClient.get('/auth/me'); // well inside the 30 s wait
    await jest.advanceTimersByTimeAsync(FLUSH_DEBOUNCE_MS + 10);
    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    stop();
    jest.useRealTimers();
  });

  test('returning to the app sends an entry that is in backoff', async () => {
    await queueBackedOff();
    const stop = startOutboxFlushTriggers();
    await settle();
    replies[`POST ${feedPath(A)}`] = feedingServer().handler(A);
    calls.length = 0;
    mockAppState.listener?.('active');
    await settle();
    await settle();
    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
    stop();
  });

  test('signing in sends an entry that is in backoff', async () => {
    await queueBackedOff();
    replies[`POST ${feedPath(A)}`] = feedingServer().handler(A);
    calls.length = 0;
    // A sign-in (the user id changed after start-up) is connection mode.
    const out = await flushForSignedInUser(USER_A.id, { appOpen: false });
    expect(out?.sent).toBe(1);
    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
  });

  test('the start-up run of the signed-in user respects the backoff', async () => {
    await queueBackedOff();
    replies[`POST ${feedPath(A)}`] = feedingServer().handler(A);
    calls.length = 0;
    const out = await flushForSignedInUser(USER_A.id, { appOpen: true });
    expect(out).toEqual({ sent: 0, rejected: 0, held: false });
    expect(posts()).toEqual([]);
    // Signed out: nothing to send, nothing posted.
    signIn(null);
    expect(await flushForSignedInUser(null, { appOpen: false })).toBeNull();
    expect(posts()).toEqual([]);
  });

  test('account deletion sends an entry that is in backoff before it clears', async () => {
    await queueBackedOff();
    replies[`POST ${feedPath(A)}`] = { status: 201, data: { id: 'row-a' } };
    replies['DELETE /auth/me'] = { status: 204, data: null };
    calls.length = 0;
    await deleteAccountWithOutbox(jest.fn(async () => undefined));
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${feedPath(A)}`, 'DELETE /auth/me']);
  });

  test('the app-open flush stops at the first failure instead of trying every entry', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true });
    replies[`POST ${feedPath(B)}`] = 'network';
    await queueLog('feeding', B, feedPath(B), { fed_at: 'x', accepted: true });
    calls.length = 0;
    const stop = startOutboxFlushTriggers();
    await settle();
    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
    stop();
  });
});

describe('the signed-in account changes while saving or sending', () => {
  test('a save that fails offline after another account signed in is NOT saved, and queued under nobody', async () => {
    replies[`POST ${feedPath(A)}`] = () => {
      signIn(USER_B, 'tok-b'); // the keeper switches accounts while the request is out
      return 'network';
    };
    await expect(createFeeding(A, { fed_at: 'x', accepted: true })).rejects.toBeInstanceOf(NotSavedError);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    expect(await hvOutbox.list(USER_B.id)).toEqual([]);
  });

  test('a real account switch part-way through a flush holds the second entry, never posting it', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true });
    replies[`POST ${feedPath(B)}`] = 'network';
    await queueLog('feeding', B, feedPath(B), { fed_at: 'x', accepted: true });
    calls.length = 0;
    replies[`POST ${feedPath(A)}`] = () => {
      signIn(USER_B, 'tok-b'); // switch right after the first send goes out
      return { status: 201, data: { id: 'row-a' } };
    };
    replies[`POST ${feedPath(B)}`] = { status: 201, data: { id: 'row-b' } };

    const out = await flushOutbox();

    expect(posts().map((c) => c.path)).toEqual([feedPath(A)]);
    expect(posts().every((c) => c.auth === 'Bearer tok')).toBe(true);
    expect(out?.sent).toBe(1);
    expect((await hvOutbox.list(USER_A.id)).map((e) => e.animalId)).toEqual([B]);
    expect(await hvOutbox.rejected(USER_A.id)).toEqual([]);
  });
});

describe('account deletion', () => {
  test('account deletion flushes then clears', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true });
    replies[`POST ${feedPath(B)}`] = 'network';
    await queueLog('feeding', B, feedPath(B), { fed_at: 'x', accepted: true });
    replies[`POST ${feedPath(B)}`] = { status: 409, data: { detail: 'closed' } };
    // A cached read for this account.
    replies['GET /animals/'] = { status: 200, data: [{ id: A }] };
    await apiClient.get('/animals/');
    await settle();
    expect([...mockStore.keys()].some((k) => k.startsWith('offline_cache_v1') && k.includes(USER_A.id))).toBe(true);

    replies[`POST ${feedPath(A)}`] = { status: 201, data: { id: 'row-a' } };
    replies['DELETE /auth/me'] = { status: 204, data: null };
    calls.length = 0;
    const logout = jest.fn(async () => {
      mockStore.delete('hv_user');
      mockStore.delete('hv_token');
    });

    await deleteAccountWithOutbox(logout);

    // First one send attempt, THEN the deletion.
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${feedPath(A)}`,
      `POST ${feedPath(B)}`,
      'DELETE /auth/me',
    ]);
    expect(logout).toHaveBeenCalled();
    // Nothing of this account is left on the phone.
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    expect(await hvOutbox.rejected(USER_A.id)).toEqual([]);
    expect([...mockStore.keys()].filter((k) => k.includes(USER_A.id))).toEqual([]);
  });

  test('a deletion that fails keeps the waiting entries', async () => {
    replies[`POST ${feedPath(A)}`] = 'network';
    await queueLog('feeding', A, feedPath(A), { fed_at: 'x', accepted: true });
    replies['DELETE /auth/me'] = 'network';
    const logout = jest.fn(async () => undefined);
    await expect(deleteAccountWithOutbox(logout)).rejects.toBeTruthy();
    expect(logout).not.toHaveBeenCalled();
    expect(await hvOutbox.list(USER_A.id)).toHaveLength(1);
  });
});


describe('final review fixes', () => {
  // Fresh animals: earlier tests in this file sent meals for A, B and C.
  const D = '3f2b8c1e-4444-4222-8333-444455556666';
  const E = '3f2b8c1e-5555-4222-8333-444455556666';
  const F = '3f2b8c1e-6666-4222-8333-444455556666';
  const G = '3f2b8c1e-7777-4222-8333-444455556666';
  const H = '3f2b8c1e-8888-4222-8333-444455556666';
  const feedPath = (id: string) => `/animals/${id}/feedings`;

  test('M3: a queued entry keeps the name it was logged under; the name is never sent', async () => {
    replies[`POST ${feedPath(D)}`] = 'network';
    await queueLog('feeding', D, feedPath(D), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true }, { label: '  Rosie ' });
    const [e] = await hvOutbox.list(USER_A.id);
    expect(e.label).toBe('Rosie');
    expect(e.variables.body).not.toHaveProperty('label');
    expect(posts()[0].body).not.toHaveProperty('label');
  });

  test('M3: no name, or a blank one, stores none (as before)', async () => {
    replies[`POST ${feedPath(D)}`] = 'network';
    await queueLog('feeding', D, feedPath(D), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true });
    await queueLog('feeding', D, feedPath(D), { fed_at: '2026-12-02T11:00:00.000Z', accepted: true }, { label: '   ' });
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting).toHaveLength(2);
    for (const e of waiting) expect(e).not.toHaveProperty('label');
  });

  test('M3: Feeding Day entries carry each animal name', async () => {
    replies['POST /animals/bulk-feedings'] = 'network';
    await queueBulkFeedings({ animal_ids: [D, E, F], accepted: true }, { labels: { [D]: 'Rosie', [E]: ' Bo ' } });
    const waiting = await hvOutbox.list(USER_A.id);
    expect(waiting.map((e) => [e.animalId, e.label])).toEqual([
      [D, 'Rosie'],
      [E, 'Bo'],
      [F, undefined],
    ]);
    expect(posts()[0].body).not.toHaveProperty('labels');
  });

  test('M3: a refused entry keeps its name and the notice prefers it', async () => {
    replies[`POST ${feedPath(D)}`] = 'network';
    await queueLog('feeding', D, feedPath(D), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true }, { label: 'Rosie' });
    replies[`POST ${feedPath(D)}`] = { status: 409, data: { detail: 'This animal has died. New logs are closed.' } };
    await flushOutbox();
    const [r] = await hvOutbox.rejected(USER_A.id);
    expect(r.label).toBe('Rosie');
    // Died animals are missing from the feeding-status lookup: the stored name wins.
    expect(entryLabel(r, () => null)).toBe('Rosie');
    expect(entryLabel(r, () => 'Someone else')).toBe('Rosie');
    expect(entryLabel({ ...r, label: undefined }, () => 'Looked up')).toBe('Looked up');
    expect(entryLabel({ ...r, label: undefined })).toBeNull();
    expect(describeEntry(r, entryLabel(r))).toMatch(/^Rosie · Fed · /);
  });

  test('M11: quick Fed is offered only while no accepted meal waits', () => {
    const waiting = (accepted: boolean): OutboxEntry => ({
      id: `w-${String(accepted)}`,
      accountId: USER_A.id,
      app: 'hv',
      mutationKey: ['feeding', 'create'],
      animalId: D,
      variables: { path: feedPath(D), body: { fed_at: 'x', accepted } },
      createdAt: 1,
      attempts: 0,
      nextTryAt: 0,
    });
    expect(quickFedAllowed(pendingFeedingTag(D, [waiting(true)]))).toBe(false);
    expect(quickFedAllowed(pendingFeedingTag(D, [waiting(false)]))).toBe(true);
    expect(quickFedAllowed(pendingFeedingTag(D, []))).toBe(true);
    expect(quickFedAllowed(null)).toBe(true);
    expect(quickFedAllowed(undefined)).toBe(true);
  });

  test('M1: a reminder for an animal with a waiting meal sends the outbox and is already logged', async () => {
    replies[`POST ${feedPath(E)}`] = 'network';
    await queueLog('feeding', E, feedPath(E), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true });
    const server = feedingServer();
    replies[`POST ${feedPath(E)}`] = server.handler(E);
    calls.length = 0;

    expect(await reminderAlreadyLogged(E)).toBe(true);
    // The waiting meal went out; nothing else was posted.
    expect(posts().map((c) => c.path)).toEqual([feedPath(E)]);
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    expect(server.count()).toBe(1);
  });

  test('M1: still offline, the reminder is still not logged; the meal keeps waiting', async () => {
    replies[`POST ${feedPath(F)}`] = 'network';
    await queueLog('feeding', F, feedPath(F), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true });
    expect(await reminderAlreadyLogged(F)).toBe(true);
    expect(await hvOutbox.list(USER_A.id)).toHaveLength(1);
  });

  test('M1: a waiting refusal, or nothing waiting, does not count (and sends nothing)', async () => {
    replies[`POST ${feedPath(G)}`] = 'network';
    await queueLog('feeding', G, feedPath(G), { fed_at: '2026-12-02T10:00:00.000Z', accepted: false });
    calls.length = 0;
    expect(await reminderAlreadyLogged(G)).toBe(false);
    expect(await reminderAlreadyLogged(H)).toBe(false);
    expect(posts()).toEqual([]);
  });

  test('M1: a meal sent by the app-open flush just before the tap still counts', async () => {
    replies[`POST ${feedPath(H)}`] = 'network';
    await queueLog('feeding', H, feedPath(H), { fed_at: '2026-12-02T10:00:00.000Z', accepted: true });
    const server = feedingServer();
    replies[`POST ${feedPath(H)}`] = server.handler(H);
    expect(await flushOutbox()).toEqual({ sent: 1, rejected: 0, held: false });
    expect(await hvOutbox.list(USER_A.id)).toEqual([]);
    expect(await reminderAlreadyLogged(H)).toBe(true);
    expect(server.count()).toBe(1);
  });

  test('M1: signed out, nothing counts', async () => {
    signIn(null);
    expect(await reminderAlreadyLogged(D)).toBe(false);
  });
});
