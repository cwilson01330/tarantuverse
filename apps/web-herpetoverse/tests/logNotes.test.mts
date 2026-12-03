// Feeding, shed and weigh-in rows show the keeper's note, cut off at three
// lines. A blank note shows nothing.
// Run: node --test --experimental-strip-types tests/*.test.mts
import test from 'node:test'
import assert from 'node:assert/strict'
import { NOTE_CLAMP_LINES, isLongNote, rowNote } from '../src/lib/logNotes.ts'

test('feeding row: the note shows, trimmed', () => {
  assert.equal(rowNote('  Struck right away  '), 'Struck right away')
})

test('shed row: a multi-line note is kept as written', () => {
  assert.equal(rowNote('Came off in one piece\nEyecaps clear'), 'Came off in one piece\nEyecaps clear')
})

test('weigh-in row: a plain note shows', () => {
  assert.equal(rowNote('After a heavy meal'), 'After a heavy meal')
})

test('a blank or missing note shows nothing', () => {
  assert.equal(rowNote(''), undefined)
  assert.equal(rowNote('   \n '), undefined)
  assert.equal(rowNote(null), undefined)
  assert.equal(rowNote(undefined), undefined)
})

test('short text is not long; many lines or characters is', () => {
  assert.equal(isLongNote('Ate well'), false)
  assert.equal(isLongNote(Array.from({ length: NOTE_CLAMP_LINES + 1 }, () => 'x').join('\n')), true)
  assert.equal(isLongNote('a'.repeat(250)), true)
})

test('the API reminder text shows as no note', () => {
  assert.equal(rowNote('Logged from reminder'), undefined)
  assert.equal(rowNote('  Logged from reminder  '), undefined)
})

test('a note that only contains the reminder text still shows', () => {
  assert.equal(rowNote('Logged from reminder, ate well'), 'Logged from reminder, ate well')
})
