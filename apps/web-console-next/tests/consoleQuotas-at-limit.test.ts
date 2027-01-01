import { expect, test } from 'vitest'
import { normalize } from '../src/pages/consoleQuotas/posture'

test('using 3 of 3 organization workspaces is at the limit, not exceeded', () => {
  const posture = normalize({
    dimensions: [{
      dimensionId: 'max_workspaces',
      hardLimit: 3,
      measuredValue: 3,
    }],
  }, {})

  const workspaces = posture.dimensions[0]
  expect(workspaces.pctUsed).toBe(100)
  expect(workspaces.isExceeded, '3 of 3 workspaces is at the limit and must not show Exceeded').toBe(false)
})
