// Run after JSON Schema validation for the committed-change shape. JSON Schema
// cannot compare arbitrary workspace sets across two properties.
export function validateOciChange(event) {
  const { before, after, event_type: type, grace_window_seconds: grace } = event;
  const errors = [];
  const enabled = (state, id) => state.mode === 'all' || (state.mode === 'selected' && state.workspace_ids.includes(id));
  const removesWorkspace = before.mode === 'all'
    ? after.mode !== 'all'
    : before.mode === 'selected' && before.workspace_ids.some(id => !enabled(after, id));
  const removesByo = before.byo_flags.some(flag => flag.byo_enabled && enabled(before, flag.workspace_id)
    && !after.byo_flags.some(next => next.workspace_id === flag.workspace_id && next.byo_enabled));
  if (removesWorkspace || removesByo) {
    if (!Number.isInteger(grace) || grace < 0 || grace > 86400) errors.push('Removal requires grace_window_seconds from 0 to 86400');
  } else if (grace !== null) errors.push('Changes without removal require null grace_window_seconds');
  for (const state of [before, after]) {
    const ids = state.byo_flags.map(flag => flag.workspace_id);
    if (new Set(ids).size !== ids.length) errors.push('BYO workspace IDs must be unique');
  }
  if (type === 'oci_authorization.reauthorized' && (before.mode !== 'none' || after.mode === 'none')) {
    errors.push('Re-authorization must transition from none to an authorized mode');
  }
  return errors;
}
