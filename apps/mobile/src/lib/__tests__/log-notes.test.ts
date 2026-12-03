/**
 * History rows show the keeper's own note under the title (feeding, molt,
 * substrate change, waiting feeding). A blank note shows nothing.
 */
import { NOTE_CLAMP_LINES, isLongSubtitle, logSubtitle, pendingNote } from '../log-notes';

describe('logSubtitle', () => {
  it('feeding row: the note shows, then who logged it', () => {
    expect(logSubtitle('Took it right away', 'Logged by Sam')).toBe('Took it right away\nLogged by Sam');
  });

  it('molt row: a note with no attribution is just the note', () => {
    expect(logSubtitle('Molted overnight, lost a bit of hair', undefined)).toBe('Molted overnight, lost a bit of hair');
  });

  it('substrate row: the note is trimmed', () => {
    expect(logSubtitle('  Swapped to coco fibre  ', null)).toBe('Swapped to coco fibre');
  });

  it('a blank or missing note shows nothing', () => {
    expect(logSubtitle('', undefined)).toBeUndefined();
    expect(logSubtitle('   \n ', undefined)).toBeUndefined();
    expect(logSubtitle(null, undefined)).toBeUndefined();
    expect(logSubtitle(undefined, '')).toBeUndefined();
  });

  it('a blank note keeps the attribution line the row already had', () => {
    expect(logSubtitle('  ', 'Logged by Sam')).toBe('Logged by Sam');
  });
});

describe('pendingNote', () => {
  it('reads the note off a waiting entry body, trimmed', () => {
    expect(pendingNote({ notes: ' ate half ' })).toBe('ate half');
  });

  it('blank, missing or non-text notes give nothing', () => {
    expect(pendingNote({ notes: '  ' })).toBeUndefined();
    expect(pendingNote({})).toBeUndefined();
    expect(pendingNote({ notes: 5 })).toBeUndefined();
  });
});

describe('isLongSubtitle', () => {
  it('short text is not long', () => {
    expect(isLongSubtitle('Ate well')).toBe(false);
  });

  it('many lines or many characters is long', () => {
    expect(isLongSubtitle(Array.from({ length: NOTE_CLAMP_LINES + 1 }, () => 'x').join('\n'))).toBe(true);
    expect(isLongSubtitle('a'.repeat(200))).toBe(true);
  });
});

describe('reminder note', () => {
  it('the API\'s reminder text is not the keeper\'s note', () => {
    expect(logSubtitle('Logged from reminder', undefined)).toBeUndefined();
    expect(logSubtitle('  Logged from reminder  ', undefined)).toBeUndefined();
  });

  it('attribution still shows when the note is the reminder text', () => {
    expect(logSubtitle('Logged from reminder', 'Logged by Sam')).toBe('Logged by Sam');
  });
});
