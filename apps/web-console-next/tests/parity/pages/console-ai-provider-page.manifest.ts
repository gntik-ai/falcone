import { newPages, type ParityManifest } from '../manifest'

export const providerPath = '/v1/workspaces/synthetic-workspace/llm-provider'
export const secretsPath = '/v1/functions/workspaces/synthetic-workspace/secrets'
export const provider = {
  providerType: 'openai', endpoint: 'https://models.example.test/v1', secretRef: { workspaceSecret: 'synthetic_model_key' },
  allowedModels: ['synthetic-model'], defaultModel: 'synthetic-model',
}
const usagePath = '/v1/workspaces/synthetic-workspace/llm-usage'
const connection = { ...provider, connectionId: 'synthetic-connection', displayName: 'synthetic-connection-name', isDefault: true }
const manifest = {
  ...newPages['console-ai-provider-page'],
  roles: ['superadmin', 'tenant_owner', 'tenant_admin'],
  endpoints: {
    'ai-provider.get': { method: 'GET', path: providerPath, fixtures: {
      success: { body: provider }, empty: { status: 404, body: { code: 'LLM_PROVIDER_NOT_FOUND' } },
    } },
    'ai-provider.save': { method: 'PUT', path: providerPath, fixtures: {
      success: { body: provider },
      'secret-missing': { status: 422, body: { code: 'BYOK_WORKSPACE_SECRET_NOT_FOUND' } },
      'endpoint-blocked': { status: 400, body: { code: 'BYOK_ENDPOINT_BLOCKED' } },
    } },
    'ai-provider.secrets': { method: 'GET', path: secretsPath, fixtures: {
      success: { body: { items: [{ secretName: 'synthetic_model_key' }], page: { size: 25 } } },
    } },
    'ai-provider.connections': { method: 'GET', path: '/v1/workspaces/synthetic-workspace/llm-providers', fixtures: {
      success: { body: { items: [connection] } },
    } },
    'ai-provider.budget': { method: 'GET', path: `${usagePath}/budget`, fixtures: {
      success: { body: { currency: 'USD', limitMicros: '1500', period: 'month' } },
    } },
    'ai-provider.prices': { method: 'GET', path: `${usagePath}/prices`, fixtures: {
      success: { body: { currency: 'USD', catalogCurrency: 'USD', entries: [] } },
      unfixed: { body: { currency: null, activeList: null, catalogCurrency: 'USD', entries: [{ providerType: 'openai', model: 'synthetic-model', mode: 'sync', source: 'platform', input_micros_per_mtok: 1000000, output_micros_per_mtok: 2000000 }] } },
    } },
    'ai-provider.ledger': { method: 'GET', path: `${usagePath}/ledger`, fixtures: {
      success: { body: { items: [], nextCursor: null } },
    } },
    'ai-provider.summary': { method: 'GET', path: `${usagePath}/summary`, fixtures: {
      success: { body: { items: [{ costMicros: { USD: '250' } }] } },
    } },
  },
  fixtures: ['ai-provider.get:success', 'ai-provider.get:empty', 'ai-provider.get:403', 'ai-provider.get:500', 'ai-provider.get:network', 'ai-provider.save:secret-missing', 'ai-provider.save:endpoint-blocked'],
  sources: ['src/pages/consoleAiProvider.tsx', 'src/pages/consoleAiProvider'],
  data: [{ name: 'endpoint', locator: 'input[type="url"]' }, { name: 'secrets link', locator: 'a[href$="/console/workspace-secrets"] >> nth=-1' }],
  actions: [],
  states: [
    { fixture: 'ai-provider.get', variant: 'empty', locator: '[data-testid="ai-provider-none"]' },
    { fixture: 'ai-provider.get', variant: '403', locator: { es: 'h2:text-is("No se pudo cargar el proveedor de IA")', en: 'h2:text-is("Could not load the AI provider")' } },
    { fixture: 'ai-provider.get', variant: '500', locator: { es: 'h2:text-is("No se pudo cargar el proveedor de IA")', en: 'h2:text-is("Could not load the AI provider")' } },
  ],
} satisfies ParityManifest & { legacyRoute: null }
export default manifest
