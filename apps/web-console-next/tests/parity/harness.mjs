import { test as base } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../csp/server.mjs';
import { endpoints, responseFor, sessionFor } from './fixtures/shell.ts';
import { createEndpointRegistry } from './endpoint-registry.ts';
import { consumeResourceDiagnostic } from './resource-diagnostics.mjs';
import { catalogResponse, isPlansQuery } from './pages/console-plan-catalog-page.manifest.ts';
import { sectionFailureEndpoints } from './pages/console-functions-page.manifest.ts';
import { assertNoSampleData } from './checks.mjs';
import { expect, baseExpect, settle, trackParity, trackedParity } from './settled-expect.mjs';

// Every interface a journey can change the page through: locator and page actions, the keyboard, the mouse and the touchscreen.
// `typed` is the argument index of text the journey itself supplies, which is exempt from the sample-data check.
const INTERFACES = {
  locator: { actions: { click: -1, dblclick: -1, tap: -1, fill: 0, pressSequentially: 0, press: -1, check: -1, uncheck: -1, setChecked: -1, selectOption: -1, clear: -1, dragTo: -1, focus: -1, blur: -1, hover: -1, dispatchEvent: -1, scrollIntoViewIfNeeded: -1, setInputFiles: -1, selectText: -1 } },
  page: { actions: { click: -1, dblclick: -1, tap: -1, fill: 1, type: 1, press: -1, check: -1, uncheck: -1, setChecked: -1, selectOption: -1, dragAndDrop: -1, focus: -1, hover: -1, dispatchEvent: -1, setInputFiles: -1 } },
  keyboard: { actions: { press: -1, down: -1, up: -1, type: 0, insertText: 0 } },
  mouse: { actions: { click: -1, dblclick: -1, down: -1, up: -1, move: -1, wheel: -1 } },
  touchscreen: { actions: { tap: -1 } },
};
// Wrapped actions call each other (keyboard.press runs down and up): only the outermost call settles.
let actionDepth = 0;
function instrumentActions(page) {
  const targets = {
    locator: Object.getPrototypeOf(page.locator('html')), page: Object.getPrototypeOf(page),
    keyboard: Object.getPrototypeOf(page.keyboard), mouse: Object.getPrototypeOf(page.mouse), touchscreen: Object.getPrototypeOf(page.touchscreen),
  };
  for (const [kind, { actions }] of Object.entries(INTERFACES)) {
    const prototype = targets[kind];
    if (prototype.parityInstrumented) continue;
    for (const [name, typed] of Object.entries(actions)) {
      const original = prototype[name];
      if (typeof original !== 'function') continue;
      prototype[name] = async function (...args) {
        actionDepth += 1;
        try {
          const result = await original.apply(this, args);
          if (typed >= 0 && trackedParity() && args[typed] !== undefined) trackedParity().network.supplied.push(String(args[typed]));
          return result;
        } finally {
          actionDepth -= 1;
          if (actionDepth === 0) await settle();
        }
      };
    }
    prototype.parityInstrumented = true;
  }
}
function trackPausedClock(clock) {
  let paused = false;
  for (const method of ['pauseAt', 'resume']) {
    const original = clock[method].bind(clock);
    clock[method] = async (...args) => {
      await original(...args);
      paused = method === 'pauseAt';
    };
  }
  return async (busy) => {
    const assertReady = () => baseExpect(busy).toHaveCount(0);
    if (!paused) return assertReady();

    // React delays a Suspense reveal after committing its fallback. Advance
    // while waiting because the lazy import can schedule that timer at any point.
    let waiting = true;
    const advance = async () => {
      while (waiting) {
        await delay(50);
        if (!waiting) break;
        // The assertion may still be between retries after the route has rendered.
        const count = await busy.count();
        // Jump past React's 300 ms reveal delay. Timers started by the
        // revealed route should begin at the new paused time.
        if (waiting && count > 0) await clock.fastForward(300);
      }
    };
    const readiness = assertReady().finally(() => { waiting = false; });
    const advancing = advance();
    try { await Promise.all([readiness, advancing]); }
    finally { waiting = false; await advancing; }
  };
}
// Journeys import this expect: it settles after every readiness assertion. The harness itself uses the plain one.
export { expect };
export const test = base.extend({
  role: ['superadmin', { option: true }],
  preserveLocale: [false, { option: true }],
  pageEndpoints: [{}, { option: true }],
  server: [async ({}, use) => {
    const server = await startServer();
    try { await use(server); } finally { await server.close(); }
  }, { scope: 'worker' }],
  parity: [async ({ page, server, role, locale, pageEndpoints, preserveLocale }, use) => {
    const requests = [], unmatched = [], faults = [], injectedFailures = [], supplied = [];
    const guardRequest = async (route) => {
      if (/apikey/i.test(route.request().url())) {
        unmatched.push('API key URL forbidden');
        await route.abort();
        return false;
      }
      const request = route.request();
      const headers = new Headers(request.headers());
      if (/^\/v1\/flows\/workspaces\/[^/]+\/executions\/[^/]+\/events$/.test(new URL(request.url()).pathname) &&
          !/^Bearer\s+\S+$/i.test(headers.get('authorization') ?? '')) {
        unmatched.push('Flow events bearer required');
        await route.abort();
        return false;
      }
      return true;
    };
    const registry = createEndpointRegistry(endpoints, responseFor, pageEndpoints);
    // The selected variants decide whether a functions section 500 was injected by the fixture or is a real failure.
    let selectedVariants = {};
    const setVariants = (value) => { selectedVariants = value; registry.setVariants(value); };
    const selectsFailure = (selected) => [selected].flat().some((item) => item === '500' || item?.variant === '500');
    await page.clock.setFixedTime(new Date('2026-06-01T12:00:00Z'));
    await page.exposeBinding('__parityFault', (_, message) => { faults.push(message); });
    page.on('pageerror', (error) => faults.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error' && consumeResourceDiagnostic(message.text(), message.location().url, injectedFailures)) return;
      if (message.type() === 'error' || /#426|suspended while responding to synchronous input/i.test(message.text())) faults.push(`console.${message.type()}: ${message.text()}`);
    });
    await page.addInitScript(({ session, locale, preserveLocale }) => {
      let seed = 1075;
      Math.random = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
      sessionStorage.setItem('in-falcone.console-shell-session', JSON.stringify(session));
      if (!preserveLocale || !localStorage.getItem('falcone-next-locale')) localStorage.setItem('falcone-next-locale', locale);
      localStorage.setItem('falcone-next-theme', 'dark');
      sessionStorage.removeItem('in-falcone.console-active-context');
      localStorage.removeItem('in-falcone.console-active-context');
      window.addEventListener('unhandledrejection', (event) => { void window.__parityFault(`unhandledrejection: ${event.reason}`); });
      window.addEventListener('securitypolicyviolation', (event) => { void window.__parityFault(`securitypolicyviolation: ${event.violatedDirective}`); }, true);
    }, { session: sessionFor(role), locale, preserveLocale });
    // No browser request may leave the local test server.
    await page.route('**/*', async (route) => {
      if (!await guardRequest(route)) return;
      if (new URL(route.request().url()).origin === server.origin) return route.continue();
      unmatched.push(`External request ${route.request().method()} ${new URL(route.request().url()).pathname}`);
      await route.abort();
    });
    await page.route('**/v1/**', async (route) => {
      if (!await guardRequest(route)) return;
      const request = route.request(), url = new URL(request.url());
      const method = request.method(), path = url.pathname;
      let body;
      try { body = request.postDataJSON() ?? undefined; } catch { body = request.postData(); }
      requests.push({ method, path: path + url.search, body });
      if (body !== undefined) supplied.push(typeof body === 'string' ? body : JSON.stringify(body));
      const name = registry.find(method, path, body);
      // Other page journeys can now navigate back to the migrated catalog.
      if (url.origin === server.origin && !name && isPlansQuery(method, url)) {
        const response = catalogResponse('45-mixed', url);
        await route.fulfill({ status: response.status, json: response.body });
        return;
      }
      if (url.origin !== server.origin || !name || (name === 'capabilities' && (url.search || body !== undefined))) {
        unmatched.push(`${method} ${path}${url.search}`);
        await route.fulfill({ status: 404, json: { error_msg: '404 Route Not Found' } });
        return;
      }
      const response = registry.responseFor(name, role, body);
      if (response.delayMs) await new Promise((done) => setTimeout(done, response.delayMs));
      if ((/^\/v1\/auth\/(?:login-sessions(?:\/[^/]+\/refresh)?|signups\/policy|status-views\/[^/]+)$/.test(path) && (response.network || response.status >= 400)) ||
          (path === '/v1/async-operation-query' && (response.network || response.status === 500)) ||
          (sectionFailureEndpoints.includes(name) && response.status === 500 && selectsFailure(selectedVariants[name])) ||
          ((path === '/v1/tenant/effective-capabilities' || /^\/v1\/workspaces\/[^/]+\/realtime$/.test(path) || path === '/v1/platform/runtime/knative') && (response.network || [401, 403, 404, 500].includes(response.status)))) {
        injectedFailures.push({ url: request.url(), kind: response.network ? 'network' : String(response.status) });
      }
      if (response.network) await route.abort('failed');
      else {
        supplied.push(JSON.stringify(response.body ?? null));
        await route.fulfill({ status: response.status ?? 200, json: response.body });
      }
    });
    const network = { requests, setVariants, supplied };
    // Page doubles in unit tests have no locators or document.
    const live = typeof page.locator === 'function' && typeof page.evaluate === 'function';
    const waitForNotBusy = live ? trackPausedClock(page.clock) : (busy) => baseExpect(busy).toHaveCount(0);
    const parity = {
      page, locale, role, network, faults,
      async open(route, variants = {}) {
        setVariants(variants);
        await page.goto(server.url(route.replace(/^\//, '')));
        await baseExpect(page.locator('main')).toBeVisible();
        await baseExpect(page.locator('main h1')).toBeVisible();
        await waitForNotBusy(page.locator('main section[aria-busy="true"]'));
        // The region sits in the ConsoleShell sidebar header, which is display:none below lg. A role query skips hidden elements,
        // so match the region by markup: at 375 px it must still gate the settle, not pass vacuously.
        const context = page.locator(`section[aria-label="${locale === 'es' ? 'Contexto activo' : 'Active context'}"]`);
        // One retrying assertion, no separate existence check: the shell may re-render the region between a count() and a follow-up expect.
        await baseExpect(context.and(page.locator('[aria-busy="true"]'))).toHaveCount(0);
        await page.evaluate(() => document.fonts.ready);
        await settle();
      },
      assertNoSampleData: () => assertNoSampleData(parity),
    };
    if (live) instrumentActions(page);
    const release = trackParity(parity, live);
    try { await use(parity); await settle(); }
    finally { release(); baseExpect(unmatched, `Unmatched requests:\n${unmatched.join('\n')}`).toEqual([]); }
  }, { auto: true }],
});
