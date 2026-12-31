import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import i18n from '../src/i18n'
import { InternetSection } from '../src/pages/consoleFunctions/InternetSection'
import type { Fn } from '../src/pages/consoleFunctions/useFunctions'

afterEach(cleanup)

test('Internet access examples use the HTTP helper arguments and return JSON with decoded body text', async () => {
  await i18n.changeLanguage('en')
  const s = { detail: { data: { execution: { allowedHosts: ['api.example.com'] } } } } as unknown as Fn

  for (const language of ['python', 'javascript', 'typescript']) {
    const view = render(<InternetSection s={s} language={language} readOnly={true} />)
    const code = view.container.querySelector('pre')?.textContent ?? ''

    expect.soft(code, `${language}: pass method and URL as separate helper arguments`)
      .toContain('falcone.http("GET", "https://api.example.com/")')
    if (language === 'python') {
      expect.soft(code).toContain('import falcone')
      expect.soft(code, 'Python: return status and UTF-8 text instead of the bytes response')
        .toMatch(/return\s*\{\s*["']status["']:\s*r\[["']status["']\],\s*["']text["']:\s*r\[["']body["']\]\.decode\(["']utf-8["']\)\s*\}/)
    } else {
      expect.soft(code, `${language}: return status and decoded text instead of the Uint8Array response`)
        .toMatch(/return\s*\{\s*status:\s*r\.status,\s*text:\s*new TextDecoder\(\)\.decode\(r\.body\)\s*\}/)
      if (language === 'typescript') expect.soft(code).toContain('main(params: unknown): unknown')
    }
    view.unmount()
  }
})
