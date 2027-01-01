import { waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { click, open, selectBucket, setup } from './consoleStorage-support'
import { bucket, presignPath, presigned } from './parity/pages/console-storage-page.manifest'

test('Download saves the exact private object bytes through the signed-in route without presigning', async () => {
  const objectPath = `/v1/storage/buckets/${bucket.resourceId}/objects/media%2Fhero.png`
  const bytes = Uint8Array.from([0, 255, 128, 13, 10, 65])
  const server = setup({
    [`GET ${objectPath}`]: { contentBase64: 'AP+ADQpB', contentType: 'image/png' },
    [`POST ${presignPath}`]: { ...presigned, url: 'http://falcone-seaweedfs-s3:8333/media-assets/media/hero.png' }
  })
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:private-object')
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = vi.fn()
  })
  const anchors: HTMLAnchorElement[] = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { anchors.push(this) })

  open()
  await selectBucket()
  click('Descargar media/hero.png')
  await waitFor(() => expect(anchors).toHaveLength(1))
  server.verify()

  const requests = server.mock.mock.calls.map(([path, init]) => `${init?.method ?? 'GET'} ${String(path)}`)
  expect(requests, 'Download must read the private object through the signed-in API instead of following a cluster-only presigned URL').toContain(`GET ${objectPath}`)
  expect(requests).not.toContain(`POST ${presignPath}`)
  expect(anchors[0]).toHaveAttribute('download', 'hero.png')
  expect(anchors[0]).toHaveAttribute('href', 'blob:private-object')
  expect(createObjectURL).toHaveBeenCalledTimes(1)
  const blob = createObjectURL.mock.calls[0][0]
  expect(blob.type).toBe('image/png')
  const saved = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
  expect(new Uint8Array(saved)).toEqual(bytes)
})
