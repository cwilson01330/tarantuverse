import { handleNotificationResponse } from '../reminder-notifications';
import { ALREADY_LOGGED_TOAST } from '../../lib/offline/pending';

const ID = '3f2b8c1e-1111-4222-8333-444455556666';
const DEFAULT = 'expo.modules.notifications.actions.DEFAULT';

// Mirrors Tarantuverse's test, with HV's payload: data.animal_id and the
// /reptile/<id> deeplink.
function resp(actionIdentifier: string, data: Record<string, unknown> = {}) {
  return {
    actionIdentifier,
    notification: {
      request: {
        identifier: 'req-1',
        content: {
          data: {
            type: 'feeding_due',
            deeplink: `/reptile/${ID}`,
            animal_id: ID,
            reminder_date: '2026-11-18',
            ...data,
          },
        },
      },
    },
  };
}

function deps(over: Partial<Record<string, any>> = {}) {
  return {
    post: jest.fn().mockResolvedValue({ action: 'fed', created: true, animal_name: 'Rosie', message: 'Logged: Rosie ate' }),
    navigate: jest.fn(),
    showToast: jest.fn(),
    isSignedIn: jest.fn().mockReturnValue(true),
    dismiss: jest.fn().mockResolvedValue(undefined),
    ...over,
  };
}

describe('handleNotificationResponse (Herpetoverse)', () => {
  it('fed posts the action with the reminder date and toasts the server message', async () => {
    const d = deps();
    await handleNotificationResponse(resp('fed') as any, d);
    expect(d.post).toHaveBeenCalledWith(ID, { action: 'fed', reminder_date: '2026-11-18' });
    expect(d.showToast).toHaveBeenCalledWith('Logged: Rosie ate');
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it('signed out never posts, and opens the animal instead of doing nothing', async () => {
    const d = deps({ isSignedIn: jest.fn().mockReturnValue(false) });
    await handleNotificationResponse(resp('refused') as any, d);
    expect(d.post).not.toHaveBeenCalled();
    expect(d.showToast).not.toHaveBeenCalled();
    expect(d.navigate).toHaveBeenCalledWith(`/reptile/${ID}`);
  });

  it('signed out with no usable deeplink does nothing', async () => {
    const d = deps({ isSignedIn: jest.fn().mockReturnValue(false) });
    await handleNotificationResponse(resp('fed', { deeplink: 'https://evil.example/x' }) as any, d);
    expect(d.post).not.toHaveBeenCalled();
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it('a 409 toasts the server detail', async () => {
    const d = deps({
      post: jest.fn().mockRejectedValue({ response: { status: 409, data: { detail: 'Rosie has died.' } } }),
    });
    await handleNotificationResponse(resp('tomorrow') as any, d);
    expect(d.showToast).toHaveBeenCalledWith('Rosie has died.');
  });

  it('a network failure toasts a generic line', async () => {
    const d = deps({ post: jest.fn().mockRejectedValue(new Error('network')) });
    await handleNotificationResponse(resp('fed') as any, d);
    expect(d.showToast).toHaveBeenCalledTimes(1);
  });

  it('open_feeding_day navigates to the Feeding Day screen', async () => {
    const d = deps();
    await handleNotificationResponse(resp('open_feeding_day', { type: 'feeding_digest', deeplink: '/feeding-day' }) as any, d);
    expect(d.navigate).toHaveBeenCalledWith('/feeding-day');
    expect(d.post).not.toHaveBeenCalled();
  });

  it('a body tap navigates to the animal', async () => {
    const d = deps();
    await handleNotificationResponse(resp(DEFAULT) as any, d);
    expect(d.navigate).toHaveBeenCalledWith(`/reptile/${ID}`);
    expect(d.post).not.toHaveBeenCalled();
  });

  it('a body tap with an unknown deeplink does nothing', async () => {
    const d = deps();
    await handleNotificationResponse(resp(DEFAULT, { deeplink: 'https://x.y' }) as any, d);
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it('a handled button tap dismisses the notification (success and failure)', async () => {
    const ok = deps();
    await handleNotificationResponse(resp('fed') as any, ok);
    expect(ok.dismiss).toHaveBeenCalledWith('req-1');

    const bad = deps({ post: jest.fn().mockRejectedValue(new Error('network')) });
    await handleNotificationResponse(resp('tomorrow') as any, bad);
    expect(bad.dismiss).toHaveBeenCalledWith('req-1');
  });

  it('a throwing dismiss never propagates', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const d = deps({ dismiss: jest.fn().mockRejectedValue(new Error('native boom')) });
    await expect(handleNotificationResponse(resp('fed') as any, d)).resolves.toBeUndefined();
    expect(d.showToast).toHaveBeenCalledWith('Logged: Rosie ate');
    warn.mockRestore();
  });

  it('a body tap does not call dismiss (the OS clears it)', async () => {
    const d = deps();
    await handleNotificationResponse(resp(DEFAULT) as any, d);
    expect(d.dismiss).not.toHaveBeenCalled();
  });

  it('a button without an animal id never posts (e.g. a Tarantuverse push that fell back onto this app)', async () => {
    const d = deps();
    await handleNotificationResponse(
      resp('fed', { animal_id: undefined, invert_id: ID, deeplink: `/invert/${ID}` }) as any,
      d,
    );
    expect(d.post).not.toHaveBeenCalled();
    expect(d.showToast).not.toHaveBeenCalled();
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it('a Tarantuverse push body tap does not navigate (HV has no /invert route)', async () => {
    const d = deps();
    await handleNotificationResponse(
      resp(DEFAULT, { animal_id: undefined, invert_id: ID, deeplink: `/invert/${ID}` }) as any,
      d,
    );
    expect(d.navigate).not.toHaveBeenCalled();
    expect(d.post).not.toHaveBeenCalled();
  });
});

describe('registerReminderCategories', () => {
  afterEach(() => {
    jest.dontMock('expo-notifications');
    jest.resetModules();
  });

  it('registers both button sets with the button ids', async () => {
    const setNotificationCategoryAsync = jest.fn().mockResolvedValue(undefined);
    jest.resetModules();
    jest.doMock('expo-notifications', () => ({ setNotificationCategoryAsync }), { virtual: true });
    const { registerReminderCategories: register } = require('../reminder-notifications');
    await register();
    expect(setNotificationCategoryAsync).toHaveBeenCalledTimes(2);
    const [dueId, dueButtons] = setNotificationCategoryAsync.mock.calls[0];
    expect(dueId).toBe('feeding_due');
    expect(dueButtons.map((b: any) => b.identifier)).toEqual(['fed', 'refused', 'tomorrow']);
    const [summaryId, summaryButtons] = setNotificationCategoryAsync.mock.calls[1];
    expect(summaryId).toBe('feeding_summary');
    expect(summaryButtons.map((b: any) => b.identifier)).toEqual(['open_feeding_day']);
  });

  it('a throwing native call does not propagate', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.resetModules();
    jest.doMock(
      'expo-notifications',
      () => ({ setNotificationCategoryAsync: jest.fn().mockRejectedValue(new Error('native boom')) }),
      { virtual: true },
    );
    const { registerReminderCategories: register } = require('../reminder-notifications');
    await expect(register()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});


// Final review M1: a meal logged offline that is still waiting on this phone
// must not be logged a second time by the reminder's Fed / Refused button.
describe('handleNotificationResponse: a meal already waiting on this phone', () => {
  it('fed: does not post, toasts "Already logged on this phone" and dismisses', async () => {
    const alreadyLogged = jest.fn().mockResolvedValue(true);
    const d = deps({ alreadyLogged });
    await handleNotificationResponse(resp('fed') as any, d);
    expect(alreadyLogged).toHaveBeenCalledWith(ID);
    expect(d.post).not.toHaveBeenCalled();
    expect(d.showToast).toHaveBeenCalledWith('Already logged on this phone');
    expect(ALREADY_LOGGED_TOAST).toBe('Already logged on this phone');
    expect(d.dismiss).toHaveBeenCalledWith('req-1');
  });

  it('refused: does not post either', async () => {
    const d = deps({ alreadyLogged: jest.fn().mockResolvedValue(true) });
    await handleNotificationResponse(resp('refused') as any, d);
    expect(d.post).not.toHaveBeenCalled();
    expect(d.showToast).toHaveBeenCalledWith('Already logged on this phone');
  });

  it('tomorrow is a snooze, not a meal: it never asks and still posts', async () => {
    const alreadyLogged = jest.fn().mockResolvedValue(true);
    const d = deps({ alreadyLogged });
    await handleNotificationResponse(resp('tomorrow') as any, d);
    expect(alreadyLogged).not.toHaveBeenCalled();
    expect(d.post).toHaveBeenCalledWith(ID, { action: 'tomorrow', reminder_date: expect.any(String) });
  });

  it('nothing waiting: posts as before', async () => {
    const d = deps({ alreadyLogged: jest.fn().mockResolvedValue(false) });
    await handleNotificationResponse(resp('fed') as any, d);
    expect(d.post).toHaveBeenCalledTimes(1);
    expect(d.showToast).toHaveBeenCalledWith('Logged: Rosie ate');
  });

  it('a check that throws falls back to posting (the old behaviour)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const d = deps({ alreadyLogged: jest.fn().mockRejectedValue(new Error('storage')) });
    await handleNotificationResponse(resp('fed') as any, d);
    expect(d.post).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('signed out never asks', async () => {
    const alreadyLogged = jest.fn().mockResolvedValue(true);
    const d = deps({ alreadyLogged, isSignedIn: jest.fn().mockReturnValue(false) });
    await handleNotificationResponse(resp('fed') as any, d);
    expect(alreadyLogged).not.toHaveBeenCalled();
    expect(d.post).not.toHaveBeenCalled();
  });
});
