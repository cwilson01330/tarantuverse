// Notes on history rows (feeding, molt, substrate change, water). Pure.
// Web copy of apps/mobile/src/lib/log-notes.ts (logSubtitle + isLongSubtitle;
// the waiting-entry helper is mobile-only because only mobile works offline).

/** Rows show this many lines of a note; the rest opens on tap. */
export const NOTE_CLAMP_LINES = 3
/** Rough size past which three lines will not hold the text. */
const LONG_CHARS = 200

/** Text the API writes on feedings made from a reminder button (REMINDER_NOTE in
 *  apps/api/app/routers/feedings.py). Not the keeper's words, so never shown. */
const REMINDER_NOTE = 'Logged from reminder'

/** The keeper's note (trimmed), then who logged it, as one subtitle. */
export function logSubtitle(
  notes: string | null | undefined,
  attribution?: string | null,
): string | undefined {
  const note = notes?.trim()
  const parts = [note === REMINDER_NOTE ? undefined : note, attribution?.trim()].filter((p): p is string => !!p)
  return parts.length ? parts.join('\n') : undefined
}

/** Whether a subtitle may be cut off at NOTE_CLAMP_LINES (so "More" is offered). */
export function isLongSubtitle(text: string): boolean {
  return text.length > LONG_CHARS || text.split('\n').length > NOTE_CLAMP_LINES
}
