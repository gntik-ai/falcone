import { configure, getConfig, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'

type TestCallback = () => Promise<void>
const scenario = 'a lifecycle 500 shows the error panel with the request id and Reintentar re-sends the identical POST'
let runScenario: TestCallback | undefined
let cleanUpScenario: (() => void) | undefined

test('the lifecycle 500 test waits for feedback focus when the panel renders first', async () => {
  // Register only the reported scenario so its actual focus assertion and retry are exercised.
  vi.doMock('vitest', () => ({
    expect,
    vi,
    afterEach: (callback: () => void) => { cleanUpScenario = callback },
    test: Object.assign(
      (name: string, callback: TestCallback) => {
        if (name === scenario) runScenario = callback
      },
      { each: () => () => {} },
    ),
  }))

  try {
    await import('./consolePlanDetail.test')
  } finally {
    vi.doUnmock('vitest')
  }
  if (!runScenario) throw new Error(`Could not find the plan detail scenario: ${scenario}`)

  const findByTestId = screen.findByTestId
  const { asyncWrapper } = getConfig()
  const lookup = vi.spyOn(screen, 'findByTestId').mockImplementation((id, ...options) => {
    if (id !== 'mutation-feedback') return findByTestId(id, ...options)

    // Resolve at the DOM notification. The usual timer turn can let React's
    // pending focus effect run before the scenario gets to its assertion.
    configure({ asyncWrapper: (callback) => callback() })
    try {
      return findByTestId(id, ...options)
    } finally {
      configure({ asyncWrapper })
    }
  })

  try {
    await runScenario()
  } finally {
    lookup.mockRestore()
    try {
      cleanUpScenario?.()
    } finally {
      vi.unstubAllGlobals()
    }
  }
})
