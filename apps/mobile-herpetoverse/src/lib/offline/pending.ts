/**
 * Waiting entries on screen (Herpetoverse mobile, offline mode spec section 4
 * and section 9 call 3). Pure: no React, no storage.
 *
 * The phone never works out due dates. A waiting ACCEPTED feeding only hides
 * that animal's due / overdue badge and reads "Fed · waiting to send"; a
 * waiting refusal reads "Refused · waiting to send" and changes nothing else.
 * Everything is recalculated by the server once the entry is sent.
 *
 * Kinds: 'feeding', 'shed' and 'weight' (Task 9). Sheds and weigh-ins are
 * never meals; a waiting one is a plain history row ("Waiting to send", its
 * note) and nothing is worked out from it on the phone (no weight trend).
 * A quick-feed entry has no `accepted` in its body (it is accepted by
 * definition), so it counts as a meal. Its queued body carries `fed_at`, the
 * moment of the tap (logs.ts `queuedBody`); only the online quick-feed sends
 * no date and lets the server stamp it.
 */
import type { OutboxEntry, RejectedEntry } from './outbox';
import { rowNote } from '../log-notes';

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
  const at = b.fed_at ?? b.shed_at ?? b.weighed_at;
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

/** Title of a waiting shed row: the same words as the server's shed rows (AnimalTimeline). */
function waitingShedTitle(b: Record<string, unknown>): string {
  if (b.has_retained_shed === true) return 'Shed — retained pieces';
  // The server's default for is_complete_shed is true.
  return b.is_complete_shed === false ? 'Shed logged' : 'Shed complete';
}

/** Title of a waiting weigh-in row: the grams typed, nothing compared. */
function waitingWeightTitle(b: Record<string, unknown>): string {
  const g = Number(b.weight_g);
  return Number.isFinite(g) ? `Weighed ${Math.round(g).toLocaleString()} g` : 'Weighed';
}

/** One waiting entry as a history row on the animal's detail screen. */
export type WaitingRow = {
  id: string;
  kind: 'feeding' | 'shed' | 'weight';
  /** When it happened, as the keeper logged it. */
  at: string;
  title: string;
  trailing: typeof WAITING_TO_SEND;
  /** The queued note, trimmed; undefined when blank. */
  note: string | undefined;
};

/**
 * This animal's waiting feedings, sheds and weigh-ins as history rows, newest
 * logged first. Never editable (there is no server row yet); the server's copy
 * replaces them once sent.
 */
export function waitingRowsFor(animalId: string, pending: readonly OutboxEntry[]): WaitingRow[] {
  const rows: WaitingRow[] = [];
  const mine = pending
    .filter((e) => e.animalId === animalId)
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt);
  for (const e of mine) {
    const kind = e.mutationKey[0];
    if (kind !== 'feeding' && kind !== 'shed' && kind !== 'weight') continue;
    const b = e.variables.body;
    rows.push({
      id: e.id,
      kind,
      at: entryTime(e),
      title: kind === 'feeding' ? pendingFeedingLabel(e) : kind === 'shed' ? waitingShedTitle(b) : waitingWeightTitle(b),
      trailing: WAITING_TO_SEND,
      note: rowNote(typeof b.notes === 'string' ? b.notes : undefined),
    });
  }
  return rows;
}

/** Whether a saved shed may trigger the store-review prompt: a NEW shed saved on the server, not an edit and not one only queued on this phone. */
export function shedReviewPrompt(o: { isEdit: boolean; queued: boolean }): boolean {
  return !o.isEdit && !o.queued;
}
