import assert from 'node:assert/strict';

// Strict parser for the repository's Prometheus 0.0.4 output subset (no timestamps,
// exemplars or special float samples). Also rejects duplicate samples and bad histograms.
export function parsePrometheusText(text) {
  const types = new Map(), samples = new Map();
  assert.ok(text.endsWith('\n'));
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('# HELP ')) continue;
    if (line.startsWith('# TYPE ')) {
      const match = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram)$/.exec(line);
      assert.ok(match, line); assert.ok(!types.has(match[1]), line); types.set(match[1], match[2]); continue;
    }
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(?:[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\[\\"n])*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\[\\"n])*")*)\})? (-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(line);
    assert.ok(match, line);
    const key = match[1] + (match[2] ?? '');
    assert.ok(!samples.has(key), `duplicate ${key}`);
    assert.ok(types.has(match[1]) || types.get(match[1].replace(/_(bucket|sum|count)$/, '')) === 'histogram', line);
    assert.ok(Number.isFinite(Number(match[3])), line);
    samples.set(key, Number(match[3]));
  }
  for (const [name, type] of types) if (type === 'histogram') {
    for (const [key, count] of samples) if (key.startsWith(name + '_count')) {
      const labels = key.slice((name + '_count').length);
      const bucketLabels = labels ? labels.slice(0, -1) + ',le="+Inf"}' : '{le="+Inf"}';
      assert.equal(samples.get(name + '_bucket' + bucketLabels), count);
    }
  }
  return samples;
}
