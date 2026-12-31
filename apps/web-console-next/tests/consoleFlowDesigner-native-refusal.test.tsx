import { expect, test } from 'vitest'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
import { executionError } from '../src/pages/flowExecution'
import { describeFlowValidationError } from '../src/pages/consoleFlowDesigner/validation-errors'

test('a native refusal names the step and its reason in both languages', () => {
  expect(Object.keys(es.nativeRefusal)).toEqual(Object.keys(en.nativeRefusal))
  const error = { code: 'NATIVE_DEFINITION_REJECTED', nodeId: 'storage-get-2', params: { reason: 'unreachable', nodeId: 'storage-get-2' } }
  expect(describeFlowValidationError(error, 'en')).toBe('Step "storage-get-2" is not connected: no path leads to it from the first step.')
  expect(describeFlowValidationError(error, 'es')).toContain('El paso "storage-get-2" no está conectado')
  expect(describeFlowValidationError({ ...error, params: { reason: 'missing_fields', nodeId: 'get', fields: 'bucketId, objectKey' } }, 'en')).toContain('bucketId, objectKey')
  expect(describeFlowValidationError({ ...error, params: { reason: 'not-a-reason' } }, 'en')).toBe(en.validationUnknown)
})

test('a refused start shows the step and the reason that the refusal carries', () => {
  const cause = { status: 422, code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: storage-get-2',
    errors: [{ code: 'NATIVE_DEFINITION_REJECTED', nodeId: 'storage-get-2', params: { reason: 'unreachable', nodeId: 'storage-get-2' } }] }
  expect(executionError(cause, 'en')?.text).toBe('Step "storage-get-2" is not connected: no path leads to it from the first step.')
  expect(executionError(cause, 'es')?.text).toContain('no está conectado')
  expect(executionError({ ...cause, errors: undefined }, 'en')).toEqual({ key: 'unsupportedStep', step: 'storage-get-2' })
})
