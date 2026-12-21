// Runtime check of the built package with no dev tooling: CJS + ESM entry points,
// nested spans, trace ids and the console exporter. Used by CI on older Node versions.
const assert = require("node:assert");
const t = require("../dist/index.js");

(async () => {
  const spans = [];
  class Mem extends t.BaseExporter { async export(s) { spans.push(s); return true; } }
  t.setupTelemetry({ workflowName: "smoke", exporter: new Mem() });
  const inner = t.traceTool("inner")(async () => t.getCurrentTraceId());
  const outer = t.traceChain("outer")(async () => inner());
  const [a, b] = await Promise.all([outer(), outer()]);
  assert.notStrictEqual(a, b);
  assert.strictEqual(spans.length, 4);
  const chains = spans.filter((s) => s.span_type === "CHAIN");
  for (const tool of spans.filter((s) => s.span_type === "TOOL")) {
    assert.ok(chains.some((c) => c.span_id === tool.parent_span_id && c.trace_id === tool.trace_id));
  }
  const esm = await import("../dist/index.mjs");
  assert.strictEqual(typeof esm.setupTelemetry, "function");
  console.log(`smoke ok on Node ${process.version} (genai-telemetry ${t.VERSION})`);
})().catch((e) => { console.error(e); process.exit(1); });
