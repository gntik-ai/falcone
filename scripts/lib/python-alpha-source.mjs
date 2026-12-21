// Shared by the staging journey and its component builder.
export function assemblePythonAlphaSource(handler) {
  return handler + '\n\ndef handle(params):\n    return json.loads(Handler().handle(json.dumps(params).encode()))\n';
}
