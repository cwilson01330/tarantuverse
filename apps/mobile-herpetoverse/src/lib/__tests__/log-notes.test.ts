/**
 * Feeding, shed and weigh-in rows show the keeper's note on their own line.
 * A blank note shows nothing.
 */
import { NOTE_CLAMP_LINES, isLongNote, rowNote } from '../log-notes';

describe('rowNote', () => {
  it('feeding row: the note shows, trimmed', () => {
    expect(rowNote('  Struck right away  ')).toBe('Struck right away');
  });

  it('shed row: a multi-line note is kept as written', () => {
    expect(rowNote('Came off in one piece\nEyecaps clear')).toBe('Came off in one piece\nEyecaps clear');
  });

  it('weigh-in row: a plain note shows', () => {
    expect(rowNote('After a heavy meal')).toBe('After a heavy meal');
  });

  it('a blank or missing note shows nothing', () => {
    expect(rowNote('')).toBeUndefined();
    expect(rowNote('   \n ')).toBeUndefined();
    expect(rowNote(null)).toBeUndefined();
    expect(rowNote(undefined)).toBeUndefined();
  });
});

describe('isLongNote', () => {
  it('short text is not long; many lines or characters is', () => {
    expect(isLongNote('Ate well')).toBe(false);
    expect(isLongNote(Array.from({ length: NOTE_CLAMP_LINES + 1 }, () => 'x').join('\n'))).toBe(true);
    expect(isLongNote('a'.repeat(200))).toBe(true);
  });
});

describe('reminder note', () => {
  it('the API reminder text shows as no note', () => {
    expect(rowNote('Logged from reminder')).toBeUndefined();
    expect(rowNote('  Logged from reminder  ')).toBeUndefined();
  });

  it('a note that only contains the reminder text still shows', () => {
    expect(rowNote('Logged from reminder, ate well')).toBe('Logged from reminder, ate well');
  });
});
