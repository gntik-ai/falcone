import type { DeleteFailure } from '../deleteResource/DeleteDialog'

export function publishedFlowNames(failure: DeleteFailure): string {
  const detail = failure.detail
  const users = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail.users : null
  if (!Array.isArray(users)) return failure.message ?? ''
  return users.flatMap(user => {
    if (!user || typeof user !== 'object' || Array.isArray(user) || typeof user.flowId !== 'string') return []
    return [typeof user.name === 'string' ? `${user.name} (${user.flowId})` : user.flowId]
  }).join(', ')
}
