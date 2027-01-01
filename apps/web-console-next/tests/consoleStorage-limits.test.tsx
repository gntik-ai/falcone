import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, test } from 'vitest'
import { changeLocale } from '../src/i18n'
import { uploadFits } from '../src/pages/consoleStorage/api'
import { click, open, selectBucket, selectObject, setup } from './consoleStorage-support'
import { presignPath, presigned } from './parity/pages/console-storage-page.manifest'

for (const locale of ['en', 'es'] as const) test(`oversized uploads are rejected before reading or sending in ${locale}`, async () => {
  const server = setup()
  await changeLocale(locale)
  open()
  await selectBucket()
  click(locale === 'en' ? 'Upload object' : 'Subir objeto')
  const file = new File([], 'large.bin')
  Object.defineProperty(file, 'size', { value: 6000000 })
  fireEvent.change(screen.getByLabelText(locale === 'en' ? 'File' : 'Archivo'), { target: { files: [file] } })
  expect(screen.getByRole('alert')).toHaveTextContent(locale === 'en' ? '8,000,000' : '8.000.000')
  expect(screen.getByRole('button', { name: locale === 'en' ? 'Upload' : 'Subir' })).toBeDisabled()
  fireEvent.submit(screen.getByTestId('storage-upload'))
  expect(server.mock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
  server.verify()
})

test('upload size includes the base64 expansion and JSON envelope at the boundary', () => {
  const file = new File([], 'boundary.bin')
  const fits = (size: number) => { Object.defineProperty(file, 'size', { value: size, configurable: true }); return uploadFits(file) }
  expect(fits(5999943)).toBe(true)
  expect(fits(5999944)).toBe(false)
})

test('the link action explains that an internal endpoint is installation-only', async () => {
  const server = setup({ [`POST ${presignPath}`]: { ...presigned, publicEndpoint: false } })
  open()
  await selectObject()
  fireEvent.click(screen.getByRole('tab', { name: 'URLs prefirmadas' }))
  click('Generar URL de descarga prefirmada')
  await waitFor(() => expect(screen.getByText('Este enlace solo funciona dentro de la instalación.')).toBeVisible())
  server.verify()
})
