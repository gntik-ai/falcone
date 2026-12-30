import { listNotes } from './note-repository.mjs'
import { buildSnippetContexts } from './snippet-context-builder.mjs'
import { buildRotationProcedureSection } from './rotation-procedure-section.mjs'

function withTimeout(promise, ms = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('Upstream timeout')
      error.code = 'UPSTREAM_UNAVAILABLE'
      error.statusCode = 503
      reject(error)
    }, ms)

    promise
      .then((value) => {
        clearTimeout(timer)
        resolve(value)
      })
      .catch((error) => {
        clearTimeout(timer)
        reject(error)
      })
  })
}

function buildAuthInstructions(apiSurface) {
  return {
    method: apiSurface.authMethod ?? 'bearer_oidc',
    tokenEndpoint: apiSurface.tokenEndpoint ?? null,
    clientIdPlaceholder: '<YOUR_CLIENT_ID>',
    clientSecretPlaceholder: '<YOUR_CLIENT_SECRET>',
    scopeHint: apiSurface.scopeHint ?? 'openid profile',
    consoleRef: 'credentialLocation'
  }
}

export async function assembleWorkspaceDocs(ctx, db, internalClient) {
  try {
    const [apiSurface, effectiveCapabilities] = await Promise.all([
      withTimeout(internalClient.getApiSurface(ctx.workspaceId, ctx), 2000),
      withTimeout(internalClient.getEffectiveCapabilities(ctx.workspaceId, ctx), 2000)
    ])

    let records = Array.isArray(effectiveCapabilities.enabledServices)
      ? effectiveCapabilities.enabledServices
      : Array.isArray(effectiveCapabilities.capabilities)
        ? effectiveCapabilities.capabilities.filter((item) => item.enabled !== false)
        : []
    if (records.some((item) => (item.serviceKey ?? item.key) === 'postgres-database')) {
      const { rows } = await db.query(
        'SELECT database_name, host, port, mode FROM workspace_databases WHERE workspace_id = $1 AND tenant_id = $2',
        [ctx.workspaceId, ctx.tenantId]
      )
      // Internal provisioning addresses do not imply public access. Both public
      // endpoint settings and a workspace-owned role are required for direct TLS snippets.
      const database = rows[0]
      const publicPort = Number(process.env.WORKSPACE_POSTGRES_PUBLIC_PORT)
      const port = Number.isInteger(publicPort) && publicPort > 0 && publicPort <= 65535 ? publicPort : null
      records = records.map((item) => (item.serviceKey ?? item.key) === 'postgres-database'
        ? { ...item, host: process.env.WORKSPACE_POSTGRES_PUBLIC_HOST ?? null, port, directAccess: database?.mode === 'dedicated_role', resourceName: database?.database_name ?? null }
        : item)
    }
    if (records.some((item) => (item.serviceKey ?? item.key) === 'mongo-collection')) {
      const { rows } = await db.query(
        'SELECT database_name FROM workspace_mongo_databases WHERE workspace_id = $1 AND tenant_id = $2 ORDER BY database_name',
        [ctx.workspaceId, ctx.tenantId]
      )
      records = records.map((item) => (item.serviceKey ?? item.key) === 'mongo-collection'
        ? { ...item, resourceName: rows[0]?.database_name ?? null }
        : item)
    }
    const enabledServices = buildSnippetContexts(apiSurface, { ...effectiveCapabilities, enabledServices: records })
    const customNotes = await listNotes(db, ctx.tenantId, ctx.workspaceId)

    return {
      workspaceId: ctx.workspaceId,
      tenantId: ctx.tenantId,
      generatedAt: new Date().toISOString(),
      baseUrl: apiSurface.baseUrl ?? '',
      authInstructions: buildAuthInstructions(apiSurface),
      enabledServices,
      customNotes,
      rotationProcedureSection: buildRotationProcedureSection({
        workspaceId: ctx.workspaceId,
        tenantId: ctx.tenantId,
        baseUrl: apiSurface.baseUrl ?? ''
      }),
      stale: false
    }
  } catch (error) {
    if (error?.statusCode === 404) {
      error.code = 'WORKSPACE_NOT_FOUND'
      throw error
    }

    if (error?.code === 'UPSTREAM_UNAVAILABLE' || error?.statusCode === 503) {
      return {
        workspaceId: ctx.workspaceId,
        tenantId: ctx.tenantId,
        generatedAt: new Date().toISOString(),
        baseUrl: '',
        authInstructions: buildAuthInstructions({}),
        enabledServices: [],
        customNotes: await listNotes(db, ctx.tenantId, ctx.workspaceId),
        rotationProcedureSection: buildRotationProcedureSection({
          workspaceId: ctx.workspaceId,
          tenantId: ctx.tenantId,
          baseUrl: ''
        }),
        stale: true
      }
    }

    throw error
  }
}
