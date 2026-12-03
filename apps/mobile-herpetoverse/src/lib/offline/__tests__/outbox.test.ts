import { createOutbox, newClientId, type OutboxEntry } from '../outbox';
import type { KVStorage } from '../cache';

function memStorage(): KVStorage & { data: Map<string, string>; failWrites: boolean } {
  const data = new Map<string, string>();
  const s = {
    data,
    failWrites: false,
    async getItem(k: string) {
      return data.has(k) ? (data.get(k) as string) : null;
    },
    async setItem(k: string, v: string) {
      if (s.failWrites) throw new Error('disk full');
      data.set(k, v);
    },
    async removeItem(k: string) {
      data.delete(k);
    },
  };
  return s;
}

const axiosErr = (extra: Record<string, unknown>) => ({ isAxiosError: true, message: 'x', ...extra });
const httpErr = (status: number, data: unknown = {}) => axiosErr({ response: { status, data } });
const timeoutErr = () => axiosErr({ code: 'ECONNABORTED' });

let clock = 1_000_000;
const now = () => clock;

type NewEntry = Omit<OutboxEntry, 'attempts' | 'nextTryAt'>;
function entry(id: string, over: Partial<NewEntry> = {}): NewEntry {
  return {
    id,
    accountId: 'u1',
    app: 'tv',
    mutationKey: ['feeding', 'create'],
    animalId: 'a1',
    variables: { path: '/inverts/a1/feedings', body: { client_id: id, accepted: true } },
    createdAt: clock,
    ...over,
  };
}

function setup() {
  clock = 1_000_000;
  const storage = memStorage();
  return { storage, outbox: createOutbox(storage, now, 'tv') };
}

test('newClientId makes RFC 4122 v4 strings', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const id = newClientId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    ids.add(id);
  }
  expect(ids.size).toBe(50);
});

test('add then list returns the entry with attempts 0', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  const l = await outbox.list('u1');
  expect(l).toHaveLength(1);
  expect(l[0]).toMatchObject({ id: 'e1', attempts: 0, nextTryAt: 0 });
});

test('entries survive an app restart (new outbox over same storage)', async () => {
  const { storage, outbox } = setup();
  await outbox.add(entry('e1'));
  const again = createOutbox(storage, now, 'tv');
  expect((await again.list('u1')).map((e) => e.id)).toEqual(['e1']);
});

test('add rejects when storage fails, and nothing is listed', async () => {
  const { storage, outbox } = setup();
  storage.failWrites = true;
  await expect(outbox.add(entry('e1'))).rejects.toThrow();
  storage.failWrites = false;
  expect(await outbox.list('u1')).toEqual([]);
});

test('oldest first', async () => {
  const { outbox } = setup();
  await outbox.add(entry('late', { createdAt: 3000 }));
  await outbox.add(entry('early', { createdAt: 1000 }));
  await outbox.add(entry('mid', { createdAt: 2000 }));
  const sent: string[] = [];
  const r = await outbox.flush('u1', async (e) => {
    sent.push(e.id);
  });
  expect(sent).toEqual(['early', 'mid', 'late']);
  expect(r).toEqual({ sent: 3, rejected: 0, held: false });
  expect(await outbox.list('u1')).toEqual([]);
});

test('entries held for other account', async () => {
  const { outbox } = setup();
  await outbox.add(entry('mine', { accountId: 'u1' }));
  await outbox.add(entry('theirs', { accountId: 'u2' }));
  const sent: string[] = [];
  await outbox.flush('u2', async (e) => {
    sent.push(e.id);
  });
  expect(sent).toEqual(['theirs']);
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['mine']);
  expect(await outbox.list('u2')).toEqual([]);
});

test('401 holds entries', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.add(entry('e2', { createdAt: 2 }));
  const send = jest.fn(async () => {
    throw httpErr(401);
  });
  const r = await outbox.flush('u1', send);
  expect(r).toEqual({ sent: 0, rejected: 0, held: true });
  expect(send).toHaveBeenCalledTimes(1);
  const l = await outbox.list('u1');
  expect(l.map((e) => e.id)).toEqual(['e1', 'e2']);
  expect(l.every((e) => e.attempts === 0 && e.nextTryAt === 0)).toBe(true);
  expect(await outbox.rejected('u1')).toEqual([]);
});

test('one rejected entry does not stop the queue', async () => {
  const { outbox } = setup();
  await outbox.add(entry('bad', { createdAt: 1 }));
  await outbox.add(entry('good', { createdAt: 2 }));
  const sent: string[] = [];
  const r = await outbox.flush('u1', async (e) => {
    if (e.id === 'bad') throw httpErr(404, { detail: 'Animal not found' });
    sent.push(e.id);
  });
  expect(r).toEqual({ sent: 1, rejected: 1, held: false });
  expect(sent).toEqual(['good']);
  expect(await outbox.list('u1')).toEqual([]);
  const rej = await outbox.rejected('u1');
  expect(rej).toHaveLength(1);
  expect(rej[0]).toMatchObject({ id: 'bad', message: 'Animal not found' });
});

test('reject without a detail string uses a generic message', async () => {
  const { outbox } = setup();
  await outbox.add(entry('a'));
  await outbox.add(entry('b'));
  await outbox.flush('u1', async (e) => {
    throw e.id === 'a' ? httpErr(422, { detail: [{ msg: 'x' }] }) : httpErr(400, {});
  });
  const rej = await outbox.rejected('u1');
  expect(rej).toHaveLength(2);
  for (const r of rej) {
    expect(typeof r.message).toBe('string');
    expect(r.message.length).toBeGreaterThan(0);
  }
});

test('retry backoff', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  const failing = async () => {
    throw httpErr(503);
  };
  // New attempts value n gives nextTryAt = now + min(2^n * 15 s, 15 min).
  const expected = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000];
  for (let n = 1; n <= expected.length; n++) {
    clock += 10 * 60 * 60 * 1000; // always past the previous wait
    const r = await outbox.flush('u1', failing);
    expect(r).toEqual({ sent: 0, rejected: 0, held: false });
    const [e] = await outbox.list('u1');
    expect(e.attempts).toBe(n);
    expect(e.nextTryAt).toBe(clock + expected[n - 1]);
    expect(e.lastError).toBeTruthy();
  }
});

test('entries not yet due are skipped but later ones still tried', async () => {
  const { outbox } = setup();
  await outbox.add(entry('slow', { createdAt: 1 }));
  await outbox.flush('u1', async () => {
    throw httpErr(503); // slow now waits 30 s
  });
  clock += 5_000; // still waiting
  await outbox.add(entry('later', { createdAt: 2 }));
  const sent: string[] = [];
  const r = await outbox.flush('u1', async (e) => {
    sent.push(e.id);
  });
  expect(sent).toEqual(['later']);
  expect(r).toEqual({ sent: 1, rejected: 0, held: false });
  const left = await outbox.list('u1');
  expect(left.map((e) => e.id)).toEqual(['slow']);
  expect(left[0].attempts).toBe(1); // skipping does not count as an attempt
  clock += 26_000; // 31 s after the failure
  await outbox.flush('u1', async (e) => {
    sent.push(e.id);
  });
  expect(sent).toEqual(['later', 'slow']);
});

test('retry continues with later entries', async () => {
  const { outbox } = setup();
  await outbox.add(entry('a', { createdAt: 1 }));
  await outbox.add(entry('b', { createdAt: 2 }));
  const r = await outbox.flush('u1', async (e) => {
    if (e.id === 'a') throw httpErr(502);
  });
  expect(r).toEqual({ sent: 1, rejected: 0, held: false });
  const l = await outbox.list('u1');
  expect(l.map((e) => e.id)).toEqual(['a']);
  expect(l[0].attempts).toBe(1);
});

test('flush after timeout sends same client_id', async () => {
  const { outbox } = setup();
  await outbox.add(entry('cid-1'));
  const seen: Array<{ id: string; clientId: unknown }> = [];
  await outbox.flush('u1', async (e) => {
    seen.push({ id: e.id, clientId: e.variables.body.client_id });
    throw timeoutErr(); // reached the server, phone gave up
  });
  clock += 60_000;
  const r = await outbox.flush('u1', async (e) => {
    seen.push({ id: e.id, clientId: e.variables.body.client_id });
  });
  expect(r.sent).toBe(1);
  expect(seen).toEqual([
    { id: 'cid-1', clientId: 'cid-1' },
    { id: 'cid-1', clientId: 'cid-1' },
  ]);
});

test('concurrent flush is a no-op', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  let release: () => void = () => undefined;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const send = jest.fn(async () => {
    await gate;
  });
  const first = outbox.flush('u1', send);
  await new Promise((r) => setTimeout(r, 0));
  const second = await outbox.flush('u1', send);
  expect(second).toEqual({ sent: 0, rejected: 0, held: false });
  release();
  expect(await first).toEqual({ sent: 1, rejected: 0, held: false });
  expect(send).toHaveBeenCalledTimes(1);
});

test('an entry added during a flush is not lost', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.flush('u1', async () => {
    await outbox.add(entry('e2', { createdAt: 2 }));
  });
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['e2']);
});

test('retry on a failing entry keeps an entry added during the send', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.flush('u1', async () => {
    await outbox.add(entry('e2', { createdAt: 2 }));
    throw httpErr(503);
  });
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['e1', 'e2']);
});

test('dismiss removes a rejected entry only', async () => {
  const { outbox } = setup();
  await outbox.add(entry('bad'));
  await outbox.add(entry('waiting', { createdAt: clock + 1 }));
  await outbox.flush('u1', async (e) => {
    if (e.id === 'bad') throw httpErr(400, { detail: 'nope' });
    throw httpErr(503);
  });
  expect((await outbox.rejected('u1')).map((e) => e.id)).toEqual(['bad']);
  await outbox.dismiss('u1', 'waiting'); // not rejected: untouched
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['waiting']);
  await outbox.dismiss('u1', 'bad');
  expect(await outbox.rejected('u1')).toEqual([]);
});

test('dismiss is scoped to the account given', async () => {
  const { outbox } = setup();
  await outbox.add(entry('same', { accountId: 'u1' }));
  await outbox.add(entry('same', { accountId: 'u2' }));
  const bad = async () => {
    throw httpErr(400, { detail: 'nope' });
  };
  await outbox.flush('u1', bad);
  await outbox.flush('u2', bad);
  await outbox.dismiss('u1', 'same');
  expect(await outbox.rejected('u1')).toEqual([]);
  expect((await outbox.rejected('u2')).map((e) => e.id)).toEqual(['same']);
});

test('clearAccount removes only that account', async () => {
  const { storage, outbox } = setup();
  await outbox.add(entry('a1', { accountId: 'u1' }));
  await outbox.add(entry('a2', { accountId: 'u2' }));
  await outbox.add(entry('bad', { accountId: 'u1' }));
  await outbox.flush('u1', async (e) => {
    if (e.id === 'bad') throw httpErr(400, { detail: 'nope' });
    throw httpErr(503);
  });
  await outbox.clearAccount('u1');
  expect(await outbox.list('u1')).toEqual([]);
  expect(await outbox.rejected('u1')).toEqual([]);
  expect((await outbox.list('u2')).map((e) => e.id)).toEqual(['a2']);
  expect([...storage.data.keys()].some((k) => k.includes(encodeURIComponent('u1')))).toBe(false);
});

test('keys include app and account: the other app sees nothing', async () => {
  const { storage, outbox } = setup();
  await outbox.add(entry('e1'));
  const hv = createOutbox(storage, now, 'hv');
  expect(await hv.list('u1')).toEqual([]);
  await hv.clearAccount('u1');
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['e1']);
});

test('add refuses an entry for the other app', async () => {
  const { outbox } = setup();
  await expect(outbox.add(entry('e1', { app: 'hv' }))).rejects.toThrow();
});

test('account switch mid-flush holds the rest', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.add(entry('e2', { createdAt: 2 }));
  await outbox.add(entry('e3', { createdAt: 3 }));
  let signedIn = 'u1';
  const sent: string[] = [];
  const r = await outbox.flush(
    'u1',
    async (e) => {
      sent.push(e.id);
      signedIn = 'u2'; // the keeper switches account while the first send is in flight
    },
    { isCurrent: () => signedIn === 'u1' },
  );
  expect(sent).toEqual(['e1']);
  expect(r).toEqual({ sent: 1, rejected: 0, held: true });
  const left = await outbox.list('u1');
  expect(left.map((e) => e.id)).toEqual(['e2', 'e3']);
  expect(left.every((e) => e.attempts === 0 && e.nextTryAt === 0)).toBe(true);
  expect(await outbox.rejected('u1')).toEqual([]);
});

test('isCurrent false before the first send sends nothing', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  const send = jest.fn(async () => undefined);
  const r = await outbox.flush('u1', send, { isCurrent: () => false });
  expect(send).not.toHaveBeenCalled();
  expect(r).toEqual({ sent: 0, rejected: 0, held: true });
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['e1']);
});

test('a rejected id already in rejected is not added twice (queue write failed after the rejected write)', async () => {
  const { storage, outbox } = setup();
  await outbox.add(entry('bad'));
  const bad = async () => {
    throw httpErr(400, { detail: 'nope' });
  };
  const realSet = storage.setItem;
  storage.setItem = async (k: string, v: string) => {
    if (k.endsWith(':queue')) throw new Error('disk full');
    return realSet(k, v);
  };
  await expect(outbox.flush('u1', bad)).rejects.toThrow();
  storage.setItem = realSet;
  expect((await outbox.rejected('u1')).map((e) => e.id)).toEqual(['bad']);
  expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['bad']); // still queued
  await outbox.flush('u1', bad);
  expect((await outbox.rejected('u1')).map((e) => e.id)).toEqual(['bad']);
  expect(await outbox.list('u1')).toEqual([]);
});

test('an entry whose nextTryAt is far in the future (clock went back) counts as due', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  await outbox.flush('u1', async () => {
    throw httpErr(503); // nextTryAt = clock + 30 s
  });
  clock -= 24 * 60 * 60 * 1000; // phone clock set back a day
  const sent: string[] = [];
  const r = await outbox.flush('u1', async (e) => {
    sent.push(e.id);
  });
  expect(sent).toEqual(['e1']);
  expect(r.sent).toBe(1);
});

test('a normal backoff wait is still respected (within the 15 minute cap)', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  await outbox.flush('u1', async () => {
    throw httpErr(503);
  });
  const send = jest.fn(async () => undefined);
  clock += 10_000;
  await outbox.flush('u1', send);
  expect(send).not.toHaveBeenCalled();
});

test('a FastAPI 422 detail array becomes the joined msg fields', async () => {
  const { outbox } = setup();
  await outbox.add(entry('a'));
  await outbox.flush('u1', async () => {
    throw httpErr(422, {
      detail: [
        { loc: ['body', 'fed_at'], msg: 'Field required', type: 'missing' },
        { loc: ['body', 'food'], msg: 'Input should be a string', type: 'string_type' },
      ],
    });
  });
  const [r] = await outbox.rejected('u1');
  expect(r.message).toBe('Field required; Input should be a string');
});

test('add rejects when the QUEUE write fails, and nothing is listed', async () => {
  const { storage, outbox } = setup();
  const realSet = storage.setItem;
  storage.setItem = async (k: string, v: string) => {
    if (k.endsWith(':queue')) throw new Error('disk full');
    return realSet(k, v);
  };
  await expect(outbox.add(entry('e1'))).rejects.toThrow();
  storage.setItem = realSet;
  expect(await outbox.list('u1')).toEqual([]);
});

test('newClientId without globalThis.crypto still gives a v4 uuid', () => {
  const g = globalThis as { crypto?: unknown };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
  try {
    expect(g.crypto).toBeUndefined();
    const id = newClientId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'crypto', saved);
    else delete g.crypto;
  }
});

test('a damaged stored queue makes add reject and is never overwritten', async () => {
  const { storage, outbox } = setup();
  const key = 'offline_outbox_v1:tv:u1:queue';
  storage.data.set(key, '{not json');
  await expect(outbox.add(entry('e1'))).rejects.toThrow();
  expect(storage.data.get(key)).toBe('{not json');
});

test('ignoreBackoff sends an entry that is waiting out its backoff', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1'));
  await outbox.flush('u1', async () => {
    throw httpErr(503);
  });
  clock += 10_000; // still inside the 30 s wait
  const send = jest.fn(async () => undefined);
  const r = await outbox.flush('u1', send, { ignoreBackoff: true });
  expect(send).toHaveBeenCalledTimes(1);
  expect(r).toEqual({ sent: 1, rejected: 0, held: false });
  expect(await outbox.list('u1')).toEqual([]);
});

test('stopOnRetry stops at the first retry failure, records its backoff, and sends nothing after it', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.add(entry('e2', { createdAt: 2 }));
  const tried: string[] = [];
  const r = await outbox.flush(
    'u1',
    async (e) => {
      tried.push(e.id);
      throw httpErr(503);
    },
    { stopOnRetry: true },
  );
  expect(tried).toEqual(['e1']);
  expect(r).toEqual({ sent: 0, rejected: 0, held: false });
  const l = await outbox.list('u1');
  expect(l.find((e) => e.id === 'e1')).toMatchObject({ attempts: 1, nextTryAt: clock + 30_000 });
  expect(l.find((e) => e.id === 'e2')).toMatchObject({ attempts: 0, nextTryAt: 0 });
});

test('stopOnRetry still carries on past a rejected entry', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.add(entry('e2', { createdAt: 2 }));
  const tried: string[] = [];
  const r = await outbox.flush(
    'u1',
    async (e) => {
      tried.push(e.id);
      if (e.id === 'e1') throw httpErr(409, { detail: 'closed' });
    },
    { stopOnRetry: true },
  );
  expect(tried).toEqual(['e1', 'e2']);
  expect(r).toEqual({ sent: 1, rejected: 1, held: false });
});

test('defaults keep today: backed-off entries are skipped and a retry failure does not stop the flush', async () => {
  const { outbox } = setup();
  await outbox.add(entry('e1', { createdAt: 1 }));
  await outbox.add(entry('e2', { createdAt: 2 }));
  const tried: string[] = [];
  await outbox.flush('u1', async (e) => {
    tried.push(e.id);
    throw httpErr(503);
  });
  expect(tried).toEqual(['e1', 'e2']);
  tried.length = 0;
  await outbox.flush('u1', async (e) => {
    tried.push(e.id);
  });
  expect(tried).toEqual([]);
});
