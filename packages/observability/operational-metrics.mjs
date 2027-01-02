import pg from 'pg';

// Bounded, synchronous recording. No resource identifiers are accepted by this registry.
export function createOperationalMetrics() {
  const families = new Map();
  const finite = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  function define(name, type, help, dimensions = {}, { initialize = true } = {}) {
    const values = new Map();
    const entries = Object.entries(dimensions);
    function labels(input = {}) {
      return entries.map(([key, allowed]) => `${key}="${allowed.includes(input[key]) ? input[key] : allowed.at(-1)}"`).join(',');
    }
    function sample(input = {}, value = 1, replace = false) {
      const key = labels(input);
      values.set(key, replace ? finite(value) : (values.get(key) ?? 0) + finite(value));
    }
    families.set(name, { type, help, values });
    if (initialize && !entries.length) sample({}, 0);
    return { add: sample, set: (input, value) => sample(input, value, true) };
  }
  function histogram(name, help, dimensions = {}) {
    const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];
    const entries = Object.entries(dimensions), values = new Map();
    const keyFor = input => entries.map(([key, allowed]) => `${key}="${allowed.includes(input[key]) ? input[key] : allowed.at(-1)}"`).join(',');
    const get = key => {
      if (!values.has(key)) values.set(key, { buckets: bounds.map(le => ({ le, count: 0 })), count: 0, sum: 0 });
      return values.get(key);
    };
    if (!entries.length) get('');
    families.set(name, { type: 'histogram', help, render: () => [...values].flatMap(([key, value]) => [
      ...value.buckets.map(b => `${name}_bucket{${key ? key + ',' : ''}le="${b.le}"} ${b.count}`),
      `${name}_bucket{${key ? key + ',' : ''}le="+Inf"} ${value.count}`,
      `${name}_sum${key ? '{' + key + '}' : ''} ${value.sum}`,
      `${name}_count${key ? '{' + key + '}' : ''} ${value.count}`,
    ]) });
    return (value, input = {}) => {
      value = finite(value);
      const sample = get(keyFor(input));
      sample.count++; sample.sum += value;
      for (const bucket of sample.buckets) if (value <= bucket.le) bucket.count++;
    };
  }
  return { define, histogram, render() {
    return [...families].flatMap(([name, family]) => [
      `# HELP ${name} ${family.help}`, `# TYPE ${name} ${family.type}`,
      ...(family.render ? family.render() : [...family.values].map(([labels, value]) => `${name}${labels ? `{${labels}}` : ''} ${value}`)),
    ]).join('\n') + '\n';
  } };
}

// A scrape starts a refresh but never awaits it. A stuck reader cannot spawn more reads.
// Failed refreshes preserve the last good sample. Throttling includes failures.
export function createMetricRefresh(read, apply, { now = Date.now } = {}) {
  let next = -Infinity, pending = false;
  return () => {
    if (pending || now() < next) return;
    pending = true;
    next = now() + 30000;
    Promise.resolve().then(read).then(apply).catch(() => {}).finally(() => { pending = false; });
  };
}

// Counts cannot occupy a connection used by a run or a call. Server and client deadlines
// also bound work after a caller-side timeout; an idle metrics connection closes quickly.
export function createMetricsReader(pool) {
  if (!pool?.options || typeof pool.connect !== 'function' || typeof pool.query !== 'function') return pool;
  const reader = new pg.Pool({ ...pool.options, password: pool.options.password, max: 1, min: 0, allowExitOnIdle: true,
    idleTimeoutMillis: 1000, connectionTimeoutMillis: 1000, statement_timeout: 1000, query_timeout: 1000 });
  reader.on('error', () => {}); // An idle metrics connection must never take down the service.
  return reader;
}
