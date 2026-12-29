import type { Page, PlaywrightTestArgs, PlaywrightWorkerArgs, TestType } from '@playwright/test'
import type { PageEndpoint, Role } from '../manifest'
// @ts-expect-error Browser helpers intentionally use native JavaScript modules.
import { test as harnessTest, expect } from '../harness.mjs'
import * as check from '../checks.mjs'
import manifest, { accepted, action, inventory, createPath } from './console-functions-page.manifest'
import en from '../../../src/locales/en/pages.console-functions-page.json' with { type: 'json' }
import { FUNCTION_LANGUAGES } from '../../../../control-plane/function-builds/languages.mjs'

interface Parity {
  page: Page
  open(route: string): Promise<void>
  network: { requests: { method: string; path: string; body?: unknown }[] }
}
const test = harnessTest as TestType<PlaywrightTestArgs & { parity: Parity; role: Role; locale: string; pageEndpoints: Record<string, PageEndpoint> }, PlaywrightWorkerArgs>
const surface = (parity: Parity) => parity.page.getByTestId('console-functions-page')
const button = (parity: Parity, name: string) => surface(parity).getByRole('button', { name, exact: true })
const calls = (parity: Parity) => parity.network.requests

const sourceLanguages = FUNCTION_LANGUAGES.map(({ runtimeIds, builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample }) => ({ runtimeIds, language: builderLanguage, entryPoint, fixedEntryPoint, plainSettings, starterExample }))
const go = sourceLanguages.find(item => item.language === 'go')!
const nativeAction = { ...action(1, 'synthetic-go'), nativeEngine: true,
  execution: { runtime: 'go:1.26', entrypoint: 'Main' }, source: { inlineCode: go.starterExample } }
const baseEndpoints = manifest.endpoints!
const endpoints = { ...baseEndpoints,
  'functions-inventory': { ...baseEndpoints['functions-inventory'], fixtures: { success: { status: 200, body: { ...inventory(), sourceLanguages } } } },
  'functions-detail': { ...baseEndpoints['functions-detail'], fixtures: { success: { status: 200, body: nativeAction } } },
  'functions-create': { ...baseEndpoints['functions-create'], fixtures: { success: { status: 202, body: { ...accepted(), buildId: 'bld_synthetic_go' } } } },
  'functions-builds': { ...baseEndpoints['functions-builds'], fixtures: { success: { status: 200, body: { items: [{ buildId: 'bld_synthetic_go', status: 'succeeded', revisionId: 'go-synthetic' }] } } } },
  'functions-result': { ...baseEndpoints['functions-result'], fixtures: { success: { status: 200, body: { activationId: 'synthetic-activation-1', status: 'success', result: { hello: 'world' }, contentType: 'application/json' } } } },
  'functions-invoke': { ...baseEndpoints['functions-invoke'], fixtures: { success: { status: 200, body: { ...accepted('success'), result: { hello: 'world' } } } } },
}

test.describe('Go native source example', () => {
  test.use({ role: 'workspace_admin', locale: 'en', pageEndpoints: endpoints })
  test('deploys the example with a fixed Main, calls it and displays its result', async ({ parity }, info) => {
    await parity.open(manifest.route)
    await expect(surface(parity).getByRole('table', { name: en.inventory.caption, exact: true })).toBeVisible()
    const c = en
    await button(parity, c.deploy).click()
    await surface(parity).getByLabel(c.form.actionName, { exact: true }).fill('synthetic-go')
    await surface(parity).getByRole('combobox', { name: c.form.runtime, exact: true }).click()
    await parity.page.getByRole('option', { name: 'Go (go:1.26)', exact: true }).click()
    await expect(surface(parity).getByLabel(c.form.inlineCode, { exact: true })).toHaveValue(go.starterExample)
    await expect(surface(parity).getByLabel(c.form.entrypoint, { exact: true })).toHaveValue('Main')
    await expect(surface(parity).getByLabel(c.form.entrypoint, { exact: true })).toHaveAttribute('readonly', '')
    await expect(surface(parity).getByText(c.form.languageNotes.go, { exact: true })).toBeVisible()
    await surface(parity).getByLabel(c.form.settings, { exact: true }).fill('{"color":"blue"}')
    await expect(surface(parity).getByText(`${c.form.settingsHelp} ${c.form.settingsRead['go']}`, { exact: true })).toBeVisible()
    await check.assertAccessibility(parity)
    await check.assertResponsive(parity, 1280)
    await surface(parity).getByLabel(c.form.settings, { exact: true }).scrollIntoViewIfNeeded()
    await info.attach('go-language-choice', { body: await parity.page.screenshot({ fullPage: true }), contentType: 'image/png' })
    await button(parity, c.form.create).click()
    await expect.poll(() => calls(parity).filter(call => call.method === 'POST' && call.path === createPath).length).toBe(1)
    expect(calls(parity).find(call => call.method === 'POST' && call.path === createPath)?.body).toMatchObject({ execution: { runtime: 'go:1.26', entrypoint: 'Main', environment: { color: 'blue' } }, source: { inlineCode: go.starterExample } })
    await expect(surface(parity).getByTestId('functions-builds')).toContainText(c.builds.state.succeeded)
    await surface(parity).getByRole('tab', { name: c.tabs.invoke, exact: true }).click()
    await button(parity, c.invoke.action).click()
    await expect(surface(parity).getByTestId('functions-activation-result')).toContainText('world')
  })
})
