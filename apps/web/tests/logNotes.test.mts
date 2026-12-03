// History rows show the keeper's own note under the title (feeding, molt,
// substrate change, water). A blank note shows nothing.
// Run: pnpm --filter web test:auth   (node --test with type stripping)
import test from 'node:test'
import assert from 'node:assert/strict'
import { NOTE_CLAMP_LINES, isLongSubtitle, logSubtitle } from '../src/lib/logNotes.ts'

test('feeding row: the note shows, then who logged it', () => {
  assert.equal(logSubtitle('Took it right away', 'Logged by Sam'), 'Took it right away\nLogged by Sam')
})

test('molt row: a note with no attribution is just the note', () => {
  assert.equal(logSubtitle('Molted overnight', undefined), 'Molted overnight')
})

test('substrate row: the note is trimmed', () => {
  assert.equal(logSubtitle('  Swapped to coco fibre  ', null), 'Swapped to coco fibre')
})

test('a blank or missing note shows nothing', () => {
  assert.equal(logSubtitle('', undefined), undefined)
  assert.equal(logSubtitle('   \n ', undefined), undefined)
  assert.equal(logSubtitle(null, undefined), undefined)
})

test('a blank note keeps the attribution line the row already had', () => {
  assert.equal(logSubtitle('  ', 'Logged by Sam'), 'Logged by Sam')
})

test('short text is not long; many lines or characters is', () => {
  assert.equal(isLongSubtitle('Ate well'), false)
  assert.equal(isLongSubtitle(Array.from({ length: NOTE_CLAMP_LINES + 1 }, () => 'x').join('\n')), true)
  assert.equal(isLongSubtitle('a'.repeat(250)), true)
})

test('the API reminder text is not the keeper note', () => {
  assert.equal(logSubtitle('Logged from reminder', undefined), undefined)
  assert.equal(logSubtitle('  Logged from reminder  ', undefined), undefined)
})

test('attribution still shows when the note is the reminder text', () => {
  assert.equal(logSubtitle('Logged from reminder', 'Logged by Sam'), 'Logged by Sam')
})
