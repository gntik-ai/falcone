// The public webhook uses its own timestamp, signature and delivery headers. Keep the
// shared API-header exception confined to this exact operation; Flow management stays authenticated.
export function isPublicFlowHook(path, method) {
  return path === '/v1/flow-hooks/{hookId}' && method.toLowerCase() === 'post';
}
