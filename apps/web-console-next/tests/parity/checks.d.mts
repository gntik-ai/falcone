// Only what TypeScript tests import; the Playwright journeys consume checks.mjs as plain JavaScript.
export function assertNoSampleData(parity: {
  page: { isClosed(): boolean; evaluate(run: (strings: string[]) => unknown, strings: string[]): Promise<unknown> }
  network?: { supplied?: string[] }
}): Promise<void>
export function assertAccessibility(parity: Record<string, any>): Promise<void>
export function assertResponsive(parity: Record<string, any>, width: number): Promise<void>
export function assertRuntimeHealth(parity: Record<string, any>): Promise<void>
