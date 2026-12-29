import type { Page, PlaywrightTestArgs, PlaywrightWorkerArgs, TestType } from '@playwright/test'
import type { PageEndpoint, Role } from '../manifest'
// @ts-expect-error Browser helpers intentionally use native JavaScript modules.
import { test as harnessTest, expect } from '../harness.mjs'
import * as check from '../checks.mjs'
import manifest, { accepted, action, inventory, createPath, actionPath } from './console-functions-page.manifest'
import en from '../../../src/locales/en/pages.console-functions-page.json' with { type: 'json' }
import es from '../../../src/locales/es/pages.console-functions-page.json' with { type: 'json' }
import { FUNCTION_LANGUAGES } from '../../../../control-plane/function-builds/languages.mjs'

interface Parity {
  page: Page
  open(route: string, variants?: Record<string, string | string[]>): Promise<void>
  network: { requests: { method: string; path: string; body?: unknown }[] }
}
const test = harnessTest as TestType<PlaywrightTestArgs & { parity: Parity; role: Role; locale: string; pageEndpoints: Record<string, PageEndpoint> }, PlaywrightWorkerArgs>
const surface = (parity: Parity) => parity.page.getByTestId('console-functions-page')
const button = (parity: Parity, name: string) => surface(parity).getByRole('button', { name, exact: true })
const calls = (parity: Parity) => parity.network.requests

const sourceLanguages = FUNCTION_LANGUAGES.map(({ runtimeIds, builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample }) => ({ runtimeIds, language: builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample }))
for (const [name, runtime, entryPoint, label] of [['java', 'java:21', 'main', 'Java'], ['dotnet', 'dotnet:10', 'Main', '.NET']] as const) {
  const language = sourceLanguages.find(item => item.language === name)!
  const nativeAction = { ...action(1, `synthetic-${name}`), nativeEngine: true,
    execution: { runtime, entrypoint: entryPoint }, source: { inlineCode: language.starterExample } }
  const baseEndpoints = manifest.endpoints!
  const endpoints = { ...baseEndpoints,
    'functions-inventory': { ...baseEndpoints['functions-inventory'], fixtures: { success: { status: 200, body: { ...inventory(), sourceLanguages } } } },
    'functions-detail': { ...baseEndpoints['functions-detail'], fixtures: { success: { status: 200, body: nativeAction },
      'failed-source': { status: 200, body: { ...nativeAction, source: { inlineCode: '// broken source\ninvalid\n' } } } } },
    'functions-create': { ...baseEndpoints['functions-create'], fixtures: { success: { status: 202, body: { ...accepted(), buildId: `bld_synthetic_${name}` } } } },
    'functions-builds': { ...baseEndpoints['functions-builds'], fixtures: { ...baseEndpoints['functions-builds'].fixtures, success: { status: 200, body: { items: [{ buildId: `bld_synthetic_${name}`, status: 'succeeded', revisionId: `${name}-synthetic` }] } } } },
    'functions-result': { ...baseEndpoints['functions-result'], fixtures: { success: { status: 200, body: { activationId: 'synthetic-activation-1', status: 'success', result: { hello: 'world' }, contentType: 'application/json' } } } },
    'functions-invoke': { ...baseEndpoints['functions-invoke'], fixtures: { success: { status: 200, body: { ...accepted('success'), result: { hello: 'world' } } } } },
  }

  for (const locale of ['en', 'es']) test.describe(`${label} native source example | ${locale}`, () => {
    const copy = locale === 'es' ? es : en
    test.use({ role: 'workspace_admin', locale, pageEndpoints: endpoints })
    test('deploys the example with a fixed entry point, calls it and displays its result', async ({ parity }, info) => {
      await parity.open(manifest.route)
      await expect(surface(parity).getByRole('table', { name: copy.inventory.caption, exact: true })).toBeVisible()
      const c = copy
      await button(parity, c.deploy).click()
      await surface(parity).getByLabel(c.form.actionName, { exact: true }).fill(`synthetic-${name}`)
      await surface(parity).getByRole('combobox', { name: c.form.runtime, exact: true }).click()
      await parity.page.getByRole('option', { name: `${label} (${runtime})`, exact: true }).click()
      await expect(surface(parity).getByLabel(c.form.inlineCode, { exact: true })).toHaveValue(language.starterExample)
      await expect(surface(parity).getByLabel(c.form.entrypoint, { exact: true })).toHaveValue(entryPoint)
      await expect(surface(parity).getByLabel(c.form.entrypoint, { exact: true })).toHaveAttribute('readonly', '')
      await expect(surface(parity).getByText(c.form.languageNotes[name], { exact: true })).toBeVisible()
      await surface(parity).getByLabel(c.form.settings, { exact: true }).fill('{"color":"blue"}')
      await expect(surface(parity).getByText(`${c.form.settingsHelp} ${c.form.settingsRead[name]}`, { exact: true })).toBeVisible()
      await check.assertAccessibility(parity)
      for (const width of [375, 768, 1280]) {
        await check.assertResponsive(parity, width)
        await surface(parity).getByLabel(c.form.settings, { exact: true }).scrollIntoViewIfNeeded()
        await info.attach(`${name}-${locale}-${width}-language-choice`, { body: await parity.page.screenshot({ fullPage: true }), contentType: 'image/png' })
      }
      await button(parity, c.form.create).click()
      await expect.poll(() => calls(parity).filter(call => call.method === 'POST' && call.path === createPath).length).toBe(1)
      expect(calls(parity).find(call => call.method === 'POST' && call.path === createPath)?.body).toMatchObject({ execution: { runtime, entrypoint: entryPoint, environment: { color: 'blue' } }, source: { inlineCode: language.starterExample } })
      await expect(surface(parity).getByTestId('functions-builds')).toContainText(c.builds.state.succeeded)
      await surface(parity).getByRole('tab', { name: c.tabs.invoke, exact: true }).click()
      await button(parity, c.invoke.action).click()
      await expect(surface(parity).getByTestId('functions-activation-result')).toContainText('world')
    })
    test('shows the builder error and line, then updates with the fixed example', async ({ parity }) => {
      await parity.open(manifest.route, { 'functions-detail': 'failed-source', 'functions-builds': ['build-failed', 'success'], 'functions-update': 'update-accepted-build' })
      await surface(parity).getByRole('radio').first().check()
      const panel = surface(parity).getByTestId('functions-builds')
      await expect(panel).toHaveAttribute('data-build-status', 'failed')
      await expect(panel.getByTestId('functions-build-message')).toHaveText('synthetic syntax error')
      await expect(panel.getByTestId('functions-build-line')).toHaveText(copy.builds.line.replace('{line}', '2'))
      await expect(panel.getByTestId('functions-build-serving')).toHaveText(copy.builds.previousServes)
      await surface(parity).getByRole('tab', { name: copy.tabs.deploy, exact: true }).click()
      await surface(parity).getByLabel(copy.form.settings, { exact: true }).fill('{"color":"blue"}')
      await surface(parity).getByLabel(copy.form.inlineCode, { exact: true }).fill(language.starterExample)
      await button(parity, copy.form.update).click()
      await expect(panel).toHaveAttribute('data-build-status', 'succeeded')
      expect(calls(parity).find(call => call.method === 'PATCH' && call.path === actionPath(1))?.body).toMatchObject({
        execution: { runtime, entrypoint: entryPoint, environment: { color: 'blue' } }, source: { inlineCode: language.starterExample } })
    })

  })

}
