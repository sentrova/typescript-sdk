/**
 * Send the same spans to several backends at once.
 *
 *   npx tsx examples/multi-exporter.ts
 */
import { setupTelemetry, shutdownTelemetry, traceTool } from "genai-telemetry";

setupTelemetry({
  workflowName: "multi-backend",
  exporter: [
    { type: "splunk", url: "http://localhost:8088", token: process.env.SPLUNK_HEC_TOKEN ?? "changeme", index: "genai_traces" },
    { type: "otlp", endpoint: "http://localhost:4318", serviceName: "multi-backend" },
    { type: "file", path: "traces.jsonl" },
    { type: "console", colored: true },
  ],
});

const add = traceTool("calculator")(async (a: number, b: number) => a + b);
console.log(await add(2, 3));

await shutdownTelemetry();
