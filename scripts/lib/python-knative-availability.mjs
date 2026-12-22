// Only installation configuration declares absence; health failures never do.
export async function readKnativeAvailability(env, runtimeStatus) {
  const setting = env.FUNCTIONS_KNATIVE_AVAILABLE;
  if (setting === 'true' || setting === 'false') return setting === 'true';
  if (setting !== undefined) throw new Error('KNATIVE_AVAILABILITY_STATEMENT_REQUIRED');
  const status = await runtimeStatus();
  if (status?.mode === 'disabled') return false;
  if (['managed', 'external'].includes(status?.mode)) return true;
  throw new Error('KNATIVE_AVAILABILITY_STATEMENT_REQUIRED');
}
