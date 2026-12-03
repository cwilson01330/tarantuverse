/**
 * Notes on feeding, shed and weigh-in rows. Pure. A blank note shows nothing.
 */

/** Rows show this many lines of a note; the rest opens on tap. */
export const NOTE_CLAMP_LINES = 3;
const LONG_CHARS = 140;

/** Text the API writes on feedings made from a reminder button (REMINDER_NOTE in
 *  apps/api/app/routers/feedings.py). Not the keeper's words, so never shown. */
const REMINDER_NOTE = 'Logged from reminder';

/** The keeper's note, trimmed; undefined when blank. */
export function rowNote(notes: string | null | undefined): string | undefined {
  const t = notes?.trim();
  return t && t !== REMINDER_NOTE ? t : undefined;
}

/** Whether three lines may not hold the note (so "More" is offered). */
export function isLongNote(text: string): boolean {
  return text.length > LONG_CHARS || text.split('\n').length > NOTE_CLAMP_LINES;
}
