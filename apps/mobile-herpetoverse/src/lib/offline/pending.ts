/**
 * Waiting entries on screen (Herpetoverse mobile, offline mode spec section 4
 * and section 9 call 3). Pure: no React, no storage.
 *
 * The phone never works out due dates. A waiting ACCEPTED feeding only hides
 * that animal's due / overdue badge and reads "Fed · waiting to send"; a
 * waiting refusal reads "Refused · waiting to send" and changes nothing else.
 * Everything is recalculated by the server once the entry is sent.
 *
 * Kinds: 'feeding' now; 'shed' and 'weight' come with Task 9 and are never
 * meals. A quick-feed entry has no `accepted` in its body (it is accepted by
 * definition) and no `fed_at` (the server stamps it), so it counts as a meal
 * and its time falls back to when it was logged on the phone.
 */
import type { OutboxEntry, RejectedEntry } from './outbox';

export const WAITING_TO_SEND = 'Waiting to send';
export const FED_WAITING = 'Fed · waiting to send';
export const REFUSED_WAITING = 'Refused · waiting to send';
export const QUEUED_TOAST = "Saved on this phone · sends when you're back online";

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

/** When the entry happened, as the keeper logged it (not when it was sent). */
export function entryTime(e: Pick<OutboxEntry, 'variables' | 'createdAt'>): string {
  const b = e.variables.body;
  const at = b.fed_at ?? b.shed_at ?? b.weighed_at;
  return typeof at === 'string' && at ? at : new Date(e.createdAt).toISOString();
}

/** Short words for one entry in the "couldn't be saved" notice. */
export function describeEntry(e: OutboxEntry | RejectedEntry, animalName?: string | null): string {
  const kind = e.mutationKey[0];
  const what = isFeedingEntry(e)
    ? isAcceptedFeeding(e)
      ? 'Fed'
      : 'Refused'
    : kind === 'shed'
      ? 'Shed'
      : kind === 'weight'
        ? 'Weight'
        : 'Entry';
  const day = new Date(entryTime(e)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return [animalName || null, `${what} · ${day}`].filter(Boolean).join(' · ');
}
