import { expect, test } from 'vitest'
import { navigation } from '../src/shell/navigation'
import enCommon from '../src/locales/en/common.json'
import esCommon from '../src/locales/es/common.json'
import enRegistry from '../src/locales/en/pages.console-function-registry-page.json'
import esRegistry from '../src/locales/es/pages.console-function-registry-page.json'
import enManage from '../src/locales/en/pages.console-functions-page.json'
import esManage from '../src/locales/es/pages.console-functions-page.json'
import enQuick from '../src/locales/en/pages.console-functions-data-page.json'
import esQuick from '../src/locales/es/pages.console-functions-data-page.json'
import enRuntime from '../src/locales/en/pages.console-runtime-page.json'
import esRuntime from '../src/locales/es/pages.console-runtime-page.json'

for (const [locale, common, registry, manage, quick, runtime] of [
  ['en', enCommon, enRegistry, enManage, enQuick, enRuntime],
  ['es', esCommon, esRegistry, esManage, esQuick, esRuntime],
] as const) {
  test(`Function copy contains no retired engine names in ${locale}`, () => {
    expect(JSON.stringify({ registry, manage, quick, runtime })).not.toMatch(/openwhisk|knative/i)
  })
  test(`menu labels match the page purpose and keep existing addresses in ${locale}`, () => {
    for (const [key, path, title] of [
      ['functions-registry', '/console/functions-registry', registry.title],
      ['functions', '/console/functions', manage.title],
      ['functions-data', '/console/functions/data', quick.title],
    ] as const) {
      expect(navigation.find((entry) => entry.key === key)?.path).toBe(path)
      expect(common.navigation[key]).toBe(title)
    }
    expect(registry.manageLink).toBe(manage.title)
    expect(registry.quickLink).toBe(quick.title)
    expect(manage.registryLink).toBe(registry.title)
    expect(manage.quickLink).toBe(quick.title)
    expect(quick.registryLink).toBe(registry.title)
    expect(quick.adminLink).toBe(manage.title)
  })
  test(`loading, empty inventory, no calls, missing output and shortened logs are distinct in ${locale}`, () => {
    const sentences = [manage.inventory.loading, manage.inventory.empty, manage.activations.empty,
      manage.activations.resultNone, manage.activations.logsEmpty, manage.activations.logsTruncated]
    expect(sentences.every((sentence) => typeof sentence === 'string' && sentence.length > 10)).toBe(true)
    expect(new Set(sentences).size).toBe(sentences.length)
    expect(quick.resultMissing).not.toBe(quick.resultEmptyDescription)
    expect(runtime.nativeStatusAbsent).not.toBe(manage.write.unavailable)
  })
}
