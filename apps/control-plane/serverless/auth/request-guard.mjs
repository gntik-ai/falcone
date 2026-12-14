// The handler receives identity exclusively from verified claims.
export function createRequestGuard(verifier, handler) {
  return async (request) => {
    let identity;
    try {
      const headers = request.headers;
      const authorization = typeof headers?.get === 'function'
        ? headers.get('authorization')
        : Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() === 'authorization');
      const value = Array.isArray(authorization)
        ? (authorization.length === 1 ? authorization[0][1] : undefined) : authorization;
      const match = typeof value === 'string' && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(value);
      if (!match) throw new Error('Unauthorized');
      identity = await verifier(match[1]);
      if (!identity) throw new Error('Unauthorized');
    } catch {
      return { status: 401, body: { error: 'Unauthorized' } };
    }
    return handler(request, identity);
  };
}
