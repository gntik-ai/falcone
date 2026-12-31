// Shared publication and execution rules for native document queries.
export const FLOW_MONGO_OPERATIONS = Object.freeze(['list', 'get', 'insert', 'update', 'replace', 'delete']);
export const MONGO_UNAVAILABLE_MESSAGE = 'This installation has no document database';
export const hasDocumentDatabase = (env = process.env) => Boolean(env.MONGO_URI?.trim() || env.MONGO_HOST?.trim());
export function canRepeatMongoQuery(params) {
  const payload = params.payload ?? params.values ?? {};
  if (payload.upsert && ['update', 'replace'].includes(params.operation) && !(typeof params.documentId === 'string' && params.documentId.length > 0)) return false;
  if (params.operation !== 'update') return FLOW_MONGO_OPERATIONS.includes(params.operation);
  const operators = Object.keys(payload.update ?? {});
  return operators.length > 0 && operators.every(key => ['$set', '$unset'].includes(key));
}
