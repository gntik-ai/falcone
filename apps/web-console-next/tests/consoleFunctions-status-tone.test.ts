import { expect, test } from 'vitest'
import { statusTone } from '../src/pages/consoleFunctions/States'

test('Function build states use progress and failure tones', () => {
  expect(statusTone('building')).toBe('primary')
  expect(statusTone('build_failed')).toBe('destructive')
})
