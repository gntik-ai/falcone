import type { TFunction } from 'i18next'

// Collision-safe engine item ids may be wrapped in one-element JSON arrays.
export function formatStepId(id: string, t: TFunction): string {
  try {
    let value: unknown = JSON.parse(id)
    while (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') value = JSON.parse(value[0])
    if (Array.isArray(value) && value.length === 3 && value[0] === 'map' && typeof value[1] === 'string' && Number.isInteger(value[2]) && value[2] >= 0) {
      return t('loopItemName', { step: value[1], index: value[2] })
    }
  } catch { /* Ordinary step ids are not JSON. */ }
  return id
}
