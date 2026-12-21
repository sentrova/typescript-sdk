/**
 * Zero-code tracing: every OpenAI / Anthropic call is traced automatically.
 *
 *   npm install genai-telemetry openai
 *   OPENAI_API_KEY=... SPLUNK_HEC_URL=http://localhost:8088 SPLUNK_HEC_TOKEN=... npx tsx examples/auto-instrument.ts
 */
import OpenAI from "openai";
import { autoInstrument, setupTelemetry, shutdownTelemetry } from "genai-telemetry";

setupTelemetry({
  workflowName: "auto-instrument-demo",
  exporter: "splunk",
  splunkUrl: process.env.SPLUNK_HEC_URL!,
  splunkToken: process.env.SPLUNK_HEC_TOKEN!,
  console: true, // also print spans while you try it out
});

await autoInstrument();

const client = new OpenAI();
const response = await client.chat.completions.create({
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Say hello in five words." }],
});
console.log(response.choices[0]?.message.content);

// Short scripts: send what's buffered before exiting.
await shutdownTelemetry();
