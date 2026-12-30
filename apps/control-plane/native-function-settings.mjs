function clampStoredNativeLimit(value, minimum, maximum, fallback) {
  return Number.isInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

// Plain settings are compiled into the component. They must never contain secrets.
export function nativeFunctionSettings(execution = {}, previous = {}, env = process.env) {
  const limits = execution.limits ?? {};
  const timeoutMs = limits.timeoutMs ?? (limits.timeoutSeconds === undefined ? undefined : limits.timeoutSeconds * 1000) ?? clampStoredNativeLimit(previous.timeout_ms, 1000, 60000, 60000);
  const memoryMb = limits.memoryMb ?? clampStoredNativeLimit(previous.memory_mb, 64, 512, 256);
  const environment = Object.hasOwn(execution, 'environment') ? execution.environment : previous.plain_settings ?? {};
  const invalid = message => { throw Object.assign(new Error(message), { code: 'VALIDATION_ERROR' }); };
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) invalid('Time limit must be between 1000 and 60000 milliseconds.');
  if (!Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 512) invalid('Memory limit must be between 64 and 512 MiB.');
  if (!environment || typeof environment !== 'object' || Array.isArray(environment) || Object.keys(environment).length > 32) invalid('At most 32 plain settings are allowed.');
  for (const [name, value] of Object.entries(environment)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /SECRET|PASSWORD|TOKEN|KEY|CREDENTIAL/i.test(name)) {
      throw Object.assign(new Error('Setting names must start with a letter or underscore, contain only letters, digits and underscore, and must not name secrets.'), { code: 'SETTING_NOT_ALLOWED' });
    }
    if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value, 'utf8') > 4096) invalid('Plain setting values must be strings without null characters and at most 4 KiB each.');
  }
  if (Object.values(environment).reduce((total, value) => total + Buffer.byteLength(value, 'utf8'), 0) > 16384) invalid('Plain settings must fit in 16 KiB.');
  const ceiling = (name, fallback) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value <= 0) throw Object.assign(new Error('Invalid installation limit'), { code: 'NATIVE_LIMIT_CONFIGURATION' });
    return value;
  };
  // The pinned execution API caps memory at 256 MiB even when the worker is configured higher.
  return { timeoutMs: Math.min(timeoutMs, ceiling('FUNCTIONS_NATIVE_MAX_TIMEOUT_MS', 60000)),
    memoryMb: Math.min(memoryMb, 256, ceiling('FUNCTIONS_NATIVE_MAX_MEMORY_MB', 256)), environment: structuredClone(environment) };
}

export function nativeCallOutcome(result) {
  if (result.status === 'success') return { outcome: 'success', error: null };
  const failure = result.result;
  const reason = failure.detail?.reason;
  const refused = ['busy', 'not_found', 'GW_ADMISSION_UNAVAILABLE', 'SECRET_UNAVAILABLE'].includes(failure.code)
    || ['at_capacity', 'artifact_unavailable', 'budget_above_worker_ceiling', 'revision_pin_mismatch'].includes(reason);
  const kind = refused ? 'refused' : failure.code === 'timeout' || reason === 'max_runtime_exceeded' ? 'timeout'
    : ['handler_failed', 'invalid_input', 'invalid_handler_result', 'guest_trapped', 'fuel_exhausted', 'memory_budget_exceeded', 'host_call_budget_exceeded', 'buffer_limit_exceeded'].includes(reason) ? 'user' : 'platform';
  // The Python wrapper sends "Type: message". Preserve the full worker envelope as well.
  const match = kind === 'user' && /^([A-Za-z_][\w.]*): ([\s\S]*)$/.exec(failure.message ?? '');
  // Python tracebacks are text in the schema-valid message or log lines, not failure fields.
  let line;
  if (kind === 'user' && match) {
    const text = [failure.message ?? '', ...(result.logs ?? [])].join('\n');
    const blocks = text.split('Traceback (most recent call last):').slice(1);
    for (const block of blocks) {
      const lines = block.split('\n');
      // A traceback ends at its first nonempty, unindented exception line.
      const end = lines.findIndex(value => /^\S/.test(value));
      if (end < 0 || lines[end] !== `${match[1]}: ${match[2]}`) continue;
      const frames = [...lines.slice(0, end).join('\n').matchAll(/File "[^"\n]+", line ([1-9]\d*)/g)];
      line = Number(frames.at(-1)?.[1]);
    }
  }
  return { outcome: kind, error: { kind, type: match?.[1] ?? failure.code, message: match?.[2] ?? failure.message,
    ...(Number.isSafeInteger(line) ? { line } : {}), worker: structuredClone(failure) } };
}
