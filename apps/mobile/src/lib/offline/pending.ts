/**
 * Waiting entries on screen (Tarantuverse mobile, offline mode spec section 4
 * and section 9 call 3). Pure: no React, no storage.
 *
 * The phone never works out due dates. A waiting ACCEPTED feeding only hides
 * that animal's due / overdue badge and reads "Fed · waiting to send"; a
 * waiting refusal reads "Refused · waiting to send" and changes nothing else.
 * Everything is recalculated by the server once the entry is sent.
 *
 * A waiting molt (Task 9) is a plain history row: "Molted", "Waiting to send",
 * its note. No instar count, premolt or growth is worked out on the phone.
 */
import type { OutboxEntry, RejectedEntry } from './outbox';
import { pendingNote } from '../log-notes';

export const WAITING_TO_SEND = 'Waiting to send';
export const FED_WAITING = 'Fed · waiting to send';
export const REFUSED_WAITING = 'Refused · waiting to send';
export const QUEUED_TOAST = "Saved on this phone · sends when you're back online";
/** A reminder's Fed / Refused tapped while this animal's meal is still waiting on the phone. */
export const ALREADY_LOGGED_TOAST = 'Already logged on this phone';

/** "1 entry couldn't be saved" / "{n} entries couldn't be saved". */
export function rejectedNoticeTitle(n: number): string {
  return n === 1 ? "1 entry couldn't be saved" : `${n} entries couldn't be saved`;
}

export function isFeedingEntry(e: Pick<OutboxEntry, 'mutationKey'>): boolean {
  return e.mutationKey[0] === 'feeding';
}

/** The server's default is accepted, so only an explicit false is a refusal. */
export function isAcceptedFeeding(e: Pick<OutboxEntry, 'mutationKey' | 'variables'>): boolean {
  return isFeedingEntry(e) && e.variables.body.accepted !== false;
}

/** This animal's waiting feedings, newest first. */
export function pendingFeedingsFor<T extends OutboxEntry>(animalId: string, pending: readonly T[]): T[] {
  return pending
    .filter((e) => e.animalId === animalId && isFeedingEntry(e))
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** True when a waiting ACCEPTED feeding should hide this animal's due / overdue badge. */
export function isFedWhilePending(animalId: string, pending: readonly OutboxEntry[]): boolean {
  return pending.some((e) => e.animalId === animalId && isAcceptedFeeding(e));
}

export function pendingFeedingLabel(e: Pick<OutboxEntry, 'mutationKey' | 'variables'>): string {
  return isAcceptedFeeding(e) ? FED_WAITING : REFUSED_WAITING;
}

/**
 * The one tag a list row shows for an animal, or null. A waiting accepted
 * feeding wins (it is the one that changes the badge); `fed` says whether to
 * hide the due / overdue badge.
 */
export function pendingFeedingTag(
  animalId: string,
  pending: readonly OutboxEntry[],
): { label: string; fed: boolean } | null {
  if (isFedWhilePending(animalId, pending)) return { label: FED_WAITING, fed: true };
  return pendingFeedingsFor(animalId, pending).length > 0 ? { label: REFUSED_WAITING, fed: false } : null;
}

/**
 * Whether a list row may offer its one-tap "Fed" button. Not while a
 * waiting accepted meal shows "Fed · waiting to send": a second tap would be
 * a second meal once the 2-minute reuse of the client_id has passed.
 */
export function quickFedAllowed(tag: { fed: boolean } | null | undefined): boolean {
  return !tag?.fed;
}

/** When the entry happened, as the keeper logged it (not when it was sent). */
export function entryTime(e: Pick<OutboxEntry, 'variables' | 'createdAt'>): string {
  const b = e.variables.body;
  const at = b.fed_at ?? b.molted_at;
  return typeof at === 'string' && at ? at : new Date(e.createdAt).toISOString();
}

/**
 * The name the "couldn't be saved" notice shows for an entry: the name
 * stored when it was logged, else whatever `nameFor` finds, else none.
 */
export function entryLabel(
  e: Pick<OutboxEntry, 'animalId' | 'label'>,
  nameFor?: (animalId: string) => string | null | undefined,
): string | null {
  const own = typeof e.label === 'string' ? e.label.trim() : '';
  return own || nameFor?.(e.animalId) || null;
}

/** Short words for one entry in the "couldn't be saved" notice. */
export function describeEntry(e: OutboxEntry | RejectedEntry, animalName?: string | null): string {
  const what = isFeedingEntry(e)
    ? isAcceptedFeeding(e)
      ? 'Fed'
      : 'Refused'
    : e.mutationKey[0] === 'molt'
      ? 'Molt'
      : 'Entry';
  const day = new Date(entryTime(e)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return [animalName || null, `${what} · ${day}`].filter(Boolean).join(' · ');
}

export function isMoltEntry(e: Pick<OutboxEntry, 'mutationKey'>): boolean {
  return e.mutationKey[0] === 'molt';
}

/** Title of a waiting molt row: the same word the server's molt rows use. */
export const MOLT_ROW_TITLE = 'Molted';

/** One waiting entry as a history row on the animal's detail screen. */
export type WaitingRow = {
  id: string;
  kind: 'feeding' | 'molt';
  /** When it happened, as the keeper logged it. */
  at: string;
  title: string;
  trailing: typeof WAITING_TO_SEND;
  /** The queued note, trimmed; undefined when blank. */
  note: string | undefined;
};

/**
 * This animal's waiting feedings and molts as history rows, newest logged
 * first. Never editable (there is no server row yet); the server's copy
 * replaces them once sent.
 */
export function waitingRowsFor(animalId: string, pending: readonly OutboxEntry[]): WaitingRow[] {
  return pending
    .filter((e) => e.animalId === animalId && (isFeedingEntry(e) || isMoltEntry(e)))
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((e) => ({
      id: e.id,
      kind: isMoltEntry(e) ? ('molt' as const) : ('feeding' as const),
      at: entryTime(e),
      title: isMoltEntry(e) ? MOLT_ROW_TITLE : pendingFeedingLabel(e),
      trailing: WAITING_TO_SEND,
      note: pendingNote(e.variables.body),
    }));
}

/**
 * What a molt form does once Save has answered; the screen branches on this.
 * Online (`queued` false): every after-save step stays on (each is still gated
 * by its own rule on the screen). Queued: none of them - each needs the server
 * (a photo upload, a molt id, the died route) or celebrates a save that hasn't
 * happened yet. The keeper gets the "Saved on this phone" toast, plus
 * "Not available offline" for the photo when the photo step would have been
 * offered. Photos are never queued.
 */
export function afterMoltSave(
  queued: boolean,
  photoWouldBeOffered: boolean,
): {
  prompts: { photo: boolean; card: boolean; died: boolean; review: boolean };
  photoUnavailable: boolean;
} {
  const on = !queued;
  return {
    prompts: { photo: on, card: on, died: on, review: on },
    photoUnavailable: queued && photoWouldBeOffered,
  };
}

/**
 * Whether the "Died in molt" note may say the keeper will be offered the
 * mark-as-died step after saving. Not when the molt would only be queued.
 */
export function diedOfferPromised(o: { isEdit: boolean; keeper: boolean; offline: boolean }): boolean {
  return !o.isEdit && o.keeper && !o.offline;
}
