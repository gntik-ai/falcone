// Bound cold native calls by both attempt count and total elapsed time.
export async function warmNativeInvocation(invoke, { now = Date.now, ceilingMs = 180000, maxAttempts = 3 } = {}) {
  const started = now();
  let attempts = 0;
  while (attempts < maxAttempts && now() - started < ceilingMs) {
    attempts++;
    let timer;
    try {
      const value = await Promise.race([invoke(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('NATIVE_WARMUP_TIMEOUT')), Math.max(1, ceilingMs - (now() - started)));
      })]);
      if (now() - started > ceilingMs) throw new Error('NATIVE_WARMUP_TIMEOUT');
      // Completed failures are final; the caller checks their status/result.
      return { value, warmup: { attempts, durationMs: now() - started, maxAttempts, ceilingMs } };
    } catch { /* Retry only native invocation readiness, never result comparisons. */ }
    finally { clearTimeout(timer); }
  }
  throw Object.assign(new Error('NATIVE_WARMUP_EXHAUSTED'), {
    warmup: { attempts, durationMs: now() - started, maxAttempts, ceilingMs },
  });
}
