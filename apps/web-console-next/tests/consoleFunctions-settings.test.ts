import { expect, test, vi } from 'vitest'
import { EMPTY_DRAFT, draftFrom, validateDraft } from '../src/pages/consoleFunctions/useFunctions'

const draft = { ...EMPTY_DRAFT, nativeEngine: true, actionName: 'example', runtime: 'python:3.12', entrypoint: 'main', inlineCode: 'def main(params): return params' }

test('invalid settings receive their own validation message', () => {
  for (const environment of ['{', '[]', 'null', '{"COUNT":3}', JSON.stringify(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, 'value'])))]) {
    expect(validateDraft({ ...draft, environment })).toContainEqual({ fieldId: 'functions-environment', message: 'settingsInvalid' })
  }
  expect(validateDraft({ ...draft, environment: '{"COLOR":"blue"}' })).toEqual([])
})

test('native limits validate their field ranges', () => {
  for (const timeoutMs of ['0', '61000', 'NaN']) expect(validateDraft({ ...draft, timeoutMs })).toContainEqual({ fieldId: 'functions-timeout-ms', message: 'timeoutInvalid' })
  for (const memoryMb of ['63', '513', '64.5']) expect(validateDraft({ ...draft, memoryMb })).toContainEqual({ fieldId: 'functions-memory-mb', message: 'memoryInvalid' })
  expect(validateDraft({ ...draft, timeoutMs: '1000', memoryMb: '512' })).toEqual([])
})

test('settings validate names, null characters and UTF-8 size', () => {
  for (const environment of [{ '1invalid': 'x' }, { API_KEY: 'x' }, ...['db_password', 'apiToken', 'Secret', 'aws_secret_access_key'].map(name => ({ [name]: 'x' })), { A: 'x\0' }, { A: 'é'.repeat(2049) }]) {
    expect(validateDraft({ ...draft, environment: JSON.stringify(environment) })).toContainEqual({ fieldId: 'functions-environment', message: 'settingsInvalid' })
  }
})

vi.mock('@in-falcone/console-api/session', () => ({ requestConsoleSessionJson: vi.fn().mockResolvedValue({}) }))

test('clearing Python settings in edit mode explicitly removes the previous environment', async () => {
  const { requestConsoleSessionJson } = await import('@in-falcone/console-api/session')
  const { deployFunction } = await import('../src/pages/consoleFunctions/api')
  await deployFunction('edit', { tenantId: 'tenant', workspaceId: 'workspace', resourceId: 'function' }, { ...draft, environment: '  ' }, 'request-id')
  expect(requestConsoleSessionJson).toHaveBeenLastCalledWith('/v1/functions/actions/function', expect.objectContaining({
    method: 'PATCH', body: expect.objectContaining({ execution: expect.objectContaining({ environment: {} }) }),
  }))
})

test('Knative Python Functions retain larger limits on code edits', () => {
  const previous = { resourceId: 'legacy', actionName: 'example', execution: { runtime: 'python:3.12', entrypoint: 'main', limits: { timeoutMs: 120000, memoryMb: 1024 } }, source: { inlineCode: 'old' } }
  expect(validateDraft({ ...draftFrom(previous), inlineCode: 'updated' })).toEqual([])
  expect(validateDraft({ ...draft, nativeEngine: false, timeoutMs: '120000', memoryMb: '1024' })).toEqual([])
  expect(validateDraft({ ...draft, runtime: 'python:3.11', timeoutMs: '120000', memoryMb: '1024' })).toEqual([])
})

for (const runtime of ['nodejs:20', 'typescript']) test(`${runtime} validates native limits`, () => {
  expect(validateDraft({ ...draft, runtime, environment: '', timeoutMs: '60001' }, [{ runtimeIds: [runtime], language: runtime, entryPoint: 'main', plainSettings: false, starterExample: '' }])).toContainEqual(expect.objectContaining({ fieldId: 'functions-timeout-ms' }))
  expect(validateDraft({ ...draft, runtime, environment: '', memoryMb: '513' }, [{ runtimeIds: [runtime], language: runtime, entryPoint: 'main', plainSettings: false, starterExample: '' }])).toContainEqual(expect.objectContaining({ fieldId: 'functions-memory-mb' }))
})

test('native Python switched to Knative Node retains larger limits when source builds are off', async () => {
  const current = { ...draft, runtime: 'nodejs:20', timeoutMs: '120000', memoryMb: '1024', environment: '{invalid' }
  expect(validateDraft(current, [])).toEqual([])
  const { requestConsoleSessionJson } = await import('@in-falcone/console-api/session')
  const { deployFunction, usesNativeLimits } = await import('../src/pages/consoleFunctions/api')
  expect(usesNativeLimits(current, [])).toBe(false)
  await deployFunction('edit', { tenantId: 'tenant', workspaceId: 'workspace', resourceId: 'function' }, current, 'request-id', [])
  const call = vi.mocked(requestConsoleSessionJson).mock.calls.at(-1)
  expect((call?.[1]?.body as { execution: object }).execution).not.toHaveProperty('environment')
})

for (const runtime of ['python:3.12', 'nodejs:20', 'typescript', 'go:1.26', 'java:21', 'dotnet:10']) test(`${runtime} retains, validates and sends plain settings`, async () => {
  const { requestConsoleSessionJson } = await import('@in-falcone/console-api/session')
  const { deployFunction } = await import('../src/pages/consoleFunctions/api')
  const languages = [{ runtimeIds: [runtime], language: runtime, entryPoint: 'main', plainSettings: true, starterExample: '' }]
  const environment = { lower: 'é'.repeat(2048), _Name2: 'value' }
  const current = { ...draft, runtime, environment: JSON.stringify(environment) }
  expect(validateDraft(current, languages)).toEqual([])
  const full = Object.fromEntries(['A', 'B', 'C', 'D'].map(name => [name, 'x'.repeat(4096)]))
  expect(validateDraft({ ...current, environment: JSON.stringify(full) }, languages)).toEqual([])
  const tooLarge = { ...full, E: 'x' }
  expect(validateDraft({ ...current, environment: JSON.stringify(tooLarge) }, languages)).toContainEqual({ fieldId: 'functions-environment', message: 'settingsInvalid' })
  expect(draftFrom({ resourceId: 'function', actionName: 'example', nativeEngine: true, source: {}, execution: { runtime, environment } }).environment).toBe(JSON.stringify(environment, null, 2))
  await deployFunction('edit', { tenantId: 'tenant', workspaceId: 'workspace', resourceId: 'function' }, current, 'request-id', languages)
  expect(requestConsoleSessionJson).toHaveBeenLastCalledWith('/v1/functions/actions/function', expect.objectContaining({ body: expect.objectContaining({ execution: expect.objectContaining({ environment }) }) }))
})
