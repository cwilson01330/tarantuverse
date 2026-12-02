/**
 * useScreenOffline().reset({ keptOld }) (Task 4 fix round 1, finding M1; the
 * jest cover was deferred to Task 5). No renderer in this app, so React's
 * hooks are a small harness: state and refs live in slots that survive
 * "renders" (we re-read the hook's value after each action).
 */
jest.mock('react', () => {
  const actual = jest.requireActual('react');
  const h: { slots: unknown[]; i: number } = { slots: [], i: 0 };
  (globalThis as any).__stateHarness = h;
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
    // Callbacks are created once per mount, like the real hook (empty deps).
    useCallback: (fn: unknown, _deps: unknown[]) => {
      const idx = h.i++;
      if (!(idx in h.slots)) h.slots[idx] = fn;
      return h.slots[idx];
    },
  };
});

import { useScreenOffline } from '../state';

const harness = () => (globalThis as any).__stateHarness as { slots: unknown[]; i: number };

/** A fresh screen; `read()` re-renders and returns the hook's current value. */
function mountScreen() {
  const h = harness();
  h.slots = [];
  const read = () => {
    h.i = 0;
    return useScreenOffline();
  };
  return { read, api: read() };
}

let now = 0;
beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('reset({ keptOld })', () => {
  test('keptOld after a prior load marks that load\'s time, not now', () => {
    const { read, api } = mountScreen();
    api.reset(); // loaded fine at 1_000_000
    expect(read().offlineSince).toBeNull();

    now = 1_000_000 + 3 * 3_600_000; // three hours later the reload fails offline
    read().reset({ keptOld: true });

    expect(read().offlineSince).toBe(1_000_000);
  });

  test('keptOld with no prior load falls through to a normal reset', () => {
    const { read, api } = mountScreen();
    api.reset({ keptOld: true }); // nothing ever loaded: nothing old to show
    expect(read().offlineSince).toBeNull();

    // It recorded "loaded now", so a later keptOld has a time to show.
    now += 60_000;
    read().reset({ keptOld: true });
    expect(read().offlineSince).toBe(1_000_000);
  });

  test('keptOld merges with marks already on screen: the older time wins', () => {
    const { read, api } = mountScreen();
    api.reset(); // last successful load at 1_000_000

    // A piece served from the cache that is OLDER than the last load.
    read().markFromCache(400_000);
    now += 60_000;
    read().reset({ keptOld: true });
    expect(read().offlineSince).toBe(400_000);

    // A cached piece NEWER than the last load never moves the bar forward.
    const second = mountScreen();
    second.api.reset();
    now += 10_000;
    second.read().markFromCache(now + 5_000);
    second.read().reset({ keptOld: true });
    expect(second.read().offlineSince).toBe(1_000_000 + 60_000);
  });

  test('a plain reset after keptOld clears the bar and restarts the clock', () => {
    const { read, api } = mountScreen();
    api.reset();
    now += 120_000;
    read().reset({ keptOld: true });
    expect(read().offlineSince).toBe(1_000_000);

    now += 120_000;
    read().reset(); // a full fresh load
    expect(read().offlineSince).toBeNull();
    now += 60_000;
    read().reset({ keptOld: true });
    expect(read().offlineSince).toBe(1_000_000 + 240_000);
  });
});
