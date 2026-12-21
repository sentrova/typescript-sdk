# genai-telemetry · TypeScript / Node.js SDK

[![CI](https://github.com/sentrova/typescript-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/sentrova/typescript-sdk/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)
![TypeScript](https://img.shields.io/badge/types-included-blue.svg)

**Observability for LLM applications.** Trace every model call, retrieval, tool call, chain and agent step in your Node.js app, then send the data to the monitoring stack you already run.

```
[RETRIEVER   ] search-docs                    |     31.4ms | OK    |  | in:0 out:0 total:0
[LLM         ] openai.chat.completions.create |    798.9ms | OK    | gpt-4o | in:1203 out:96 total:1299
[CHAIN       ] rag-answer                     |    842.1ms | OK    |  | in:0 out:0 total:0
```

This is the TypeScript port of the `genai-telemetry` Python SDK. Both SDKs send the same span format, so the same Splunk GenAI Observability app and dashboards work with either one.

---

## Contents

- [Why use it](#why-use-it)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Auto-instrumentation](#auto-instrumentation)
- [Tracing your own code](#tracing-your-own-code)
- [Sessions, users, tags and scores](#sessions-users-tags-and-scores)
- [Capturing prompts and responses](#capturing-prompts-and-responses)
- [Prompt management](#prompt-management)
- [Exporters](#exporters)
- [Configuration reference](#configuration-reference)
- [Span format](#span-format)
- [Short-lived processes and serverless](#short-lived-processes-and-serverless)
- [ESM, CommonJS and bundlers](#esm-commonjs-and-bundlers)
- [Coming from the Python SDK](#coming-from-the-python-sdk)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

---

## Why use it

| | |
|---|---|
| **Zero-code tracing** | One call traces OpenAI, Anthropic, Google Gemini, LangChain.js and LlamaIndex.TS |
| **Your backend, not ours** | Splunk, Elasticsearch, OpenTelemetry (Jaeger, Tempo, Zipkin), Datadog, Prometheus, Grafana Loki, AWS CloudWatch, JSONL file, console |
| **Real traces, not flat logs** | Spans follow `await`, so an LLM call made inside a chain shows up as its child, and concurrent requests stay in separate traces |
| **Cost and quality data** | Token counts, latency and errors on every LLM span, plus scores for user feedback and eval results |
| **Sessions and users** | Tag traces with `session_id`, `user_id`, tags and metadata |
| **Privacy by default** | Prompt and response text is only recorded if you turn it on |
| **Light** | No runtime dependencies. ESM and CommonJS builds, full TypeScript types |

---

## Installation

Requires **Node.js 20 or later**.

**From npm:**

```bash
npm install genai-telemetry
```

**From GitHub** (latest `main`, builds on install):

```bash
npm install github:sentrova/typescript-sdk
```

Optional, only if you use the CloudWatch exporter:

```bash
npm install @aws-sdk/client-cloudwatch-logs
```

The SDK works from both TypeScript and plain JavaScript:

```ts
import { setupTelemetry } from "genai-telemetry";        // ESM / TypeScript
```

```js
const { setupTelemetry } = require("genai-telemetry");   // CommonJS
```

---

## Quick start

```ts
import OpenAI from "openai";
import { setupTelemetry, autoInstrument } from "genai-telemetry";

// 1. Choose where spans go
setupTelemetry({
  workflowName: "support-bot",
  exporter: "splunk",
  splunkUrl: "https://splunk.example.com:8088",
  splunkToken: process.env.SPLUNK_HEC_TOKEN,
});

// 2. Turn on automatic tracing
await autoInstrument();

// 3. Use your LLM SDK as usual
const client = new OpenAI();
const res = await client.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Hello!" }],
});
// -> one LLM span with model, tokens, latency and status
```

To try it locally first, use `exporter: "console"` and spans print to your terminal.

---

## Auto-instrumentation

`await autoInstrument()` patches whichever of these packages are installed. Packages that aren't installed are skipped.

| Framework | Package | Traced calls | Span type |
|---|---|---|---|
| OpenAI | `openai` | `chat.completions.create`, `responses.create` | `LLM` |
| | | `embeddings.create` | `EMBEDDING` |
| Anthropic | `@anthropic-ai/sdk` | `messages.create` | `LLM` |
| Google Gemini | `@google/genai`, `@google/generative-ai` | `generateContent` | `LLM` |
| | | `embedContent` | `EMBEDDING` |
| LangChain.js | `@langchain/core`, `langchain` | chat models and LLMs (`invoke`) | `LLM` |
| | | LCEL chains (`RunnableSequence`) | `CHAIN` |
| | | `AgentExecutor` (langchain 0.x) | `AGENT` |
| | | retrievers | `RETRIEVER` |
| | | tools (`StructuredTool`, `tool()`) | `TOOL` |
| LlamaIndex.TS | `llamaindex`, `@llamaindex/core` | query engines | `CHAIN` |
| | | retrievers | `RETRIEVER` |
| | | LLM calls from any provider | `LLM` |
| | | embeddings | `EMBEDDING` |

Chains, agents and query engines are recorded as parent spans. The model, retriever and tool calls inside them become their children in the same trace.

```ts
await autoInstrument({ frameworks: ["openai", "langchain"] }); // only these
await autoInstrument({ exclude: ["llamaindex"] });             // all but this

import { uninstrument, getInstrumentedFrameworks, isInstrumented } from "genai-telemetry";
getInstrumentedFrameworks();   // ["openai", "langchain"]
isInstrumented("openai");      // true
uninstrument(["openai"]);      // restore the original methods
```

`autoInstrument()` returns a map such as `{ openai: true, anthropic: false, ... }`, where `false` means the package isn't installed.

---

## Tracing your own code

Use the `trace*` wrappers for code that isn't covered by auto-instrumentation: your own pipelines, custom tools, in-house model calls.

### Wrapping functions

```ts
import { traceChain, traceLlm, traceRetrieval, traceTool } from "genai-telemetry";

const searchDocs = traceRetrieval({ vectorStore: "pinecone", name: "search-docs" })(
  async (query: string) => index.query(query),          // return an array -> documents_retrieved
);

const generate = traceLlm({ modelName: "gpt-4o", modelProvider: "openai" })(
  async (question: string, docs: string[]) =>
    client.chat.completions.create({ model: "gpt-4o", messages: build(question, docs) }),
);

const ragAnswer = traceChain("rag-answer")(async (question: string) => {
  const docs = await searchDocs(question);
  const res = await generate(question, docs);
  return res.choices[0].message.content;
});

await ragAnswer("How do I rotate my HEC token?");
```

The outermost traced call starts a new trace. Everything traced inside it, including auto-instrumented SDK calls, joins that trace as a child.

> **Token counts:** to have tokens recorded, a `traceLlm` function must return the **full response object** from the SDK, not just the text. If you want the text back, add `extractContent: true` and the wrapper returns the text while still recording tokens.

### Decorators

The same wrappers work as method decorators, with TypeScript 5 standard decorators or `experimentalDecorators`:

```ts
import { traceAgent, traceLlm, traceTool } from "genai-telemetry";

class SupportAgent {
  @traceTool("lookup_order")
  async lookupOrder(orderId: string) { /* ... */ }

  @traceLlm({ modelName: "claude-sonnet-5-5", modelProvider: "anthropic" })
  async draftReply(prompt: string) { /* return the full SDK response */ }

  @traceAgent({ agentName: "support", agentType: "tool-calling" })
  async handle(message: string) { /* ... */ }
}
```

### Available wrappers

| Wrapper | Span type | Options | Recorded automatically |
|---|---|---|---|
| `traceLlm` | `LLM` | `modelName`, `modelProvider`, `extractContent`, `promptName`, `promptVersion` | input/output/total tokens |
| `traceEmbedding` | `EMBEDDING` | `model` | input tokens |
| `traceRetrieval` | `RETRIEVER` | `vectorStore`, `embeddingModel` | number of documents returned |
| `traceTool` | `TOOL` | `toolName` | |
| `traceChain` | `CHAIN` | `name` | |
| `traceAgent` | `AGENT` | `agentName`, `agentType` | |

All wrappers also accept `name` (the span name, which defaults to the function name) and `captureContent`. Each one accepts a plain string for its main option: `traceLlm("gpt-4o")`, `traceTool("search")`, `traceChain("pipeline")`.

Errors are recorded on the span (`status: "ERROR"`, `error_message`, `error_type`) and then re-thrown unchanged.

### Lower-level API

```ts
import { getTelemetry, updateCurrentSpan } from "genai-telemetry";

const telemetry = getTelemetry();

// A span you fill in yourself
const ranked = await telemetry.startSpan("rerank", "TOOL", async (span) => {
  span.setAttribute("candidates", docs.length);
  return rerank(docs);
});

// Add attributes to whatever span is running right now
updateCurrentSpan({ prompt_name: "support-answer", prompt_version: "4" });

// Send a finished span directly (e.g. from a callback or a queue consumer)
await telemetry.sendSpan({ span_type: "LLM", name: "batch-call", duration_ms: 1520, model_name: "gpt-4o" });
```

---

## Sessions, users, tags and scores

### Trace context

```ts
import { traceContext, updateCurrentTrace } from "genai-telemetry";

app.post("/chat", async (req, res) => {
  const reply = await traceContext(
    { session_id: req.body.chatId, user_id: req.user.id, tags: ["web"] },
    async (traceId) => {
      updateCurrentTrace({ metadata: { plan: req.user.plan } }); // tags and metadata are merged
      return ragAnswer(req.body.message);
    },
  );
  res.json({ reply });
});
```

Everything traced inside `traceContext` shares one trace id, and every span carries the session, user, tags and metadata. Available keys: `session_id`, `user_id`, `tags`, `metadata`, `trace_name`, `environment`, `release`, `version`, plus any of your own.

### Scores

Attach user feedback or evaluation results to a trace:

```ts
import { score, getCurrentTraceId } from "genai-telemetry";

await score("correctness", 0.92);                        // NUMERIC, current trace
await score("thumbs_up", true, { traceId, comment: "" }); // BOOLEAN
await score("tone", "friendly", { traceId });             // CATEGORICAL
await score("faithfulness", 0.7, { traceId, spanId, source: "llm-judge", metadata: { judge: "gpt-4o" } });
```

To score a trace later (for example when a user clicks thumbs-up), save `getCurrentTraceId()` while the request runs and pass it as `traceId`. Scores are exported as `span_type: "SCORE"` events. In Splunk they go to a separate index (`genai_evals` by default).

---

## Capturing prompts and responses

Content capture is **off by default**, because prompts and answers often contain personal data. Turn it on globally, per wrapper, or both:

```ts
setupTelemetry({ workflowName: "my-app", exporter: "splunk", /* ... */ captureContent: true, maxContentLength: 10_000 });

const chat = traceLlm({ modelName: "gpt-4o", captureContent: false })(fn); // per-wrapper override
```

When on, inputs are stored as `prompt_text` and outputs as `response_text`. Each is cut to `maxContentLength` characters (default 10,000). Embedding vectors are never stored, only their count.

---

## Prompt management

Fetch versioned prompts from the GenAI Observability Splunk app (KV store collection `lf_prompts`):

```ts
import { setupPrompts, getPrompt } from "genai-telemetry";

setupPrompts({ splunkUrl: "https://splunk.example.com:8089", token: process.env.SPLUNK_TOKEN });

const prompt = await getPrompt("support-answer", {
  label: "production",                                  // or "latest", or { version: 3 }
  fallback: "Answer the customer politely: {{question}}",
});

prompt.variables;                                        // ["question"]
const text = prompt.compile({ question: "How do I reset my password?" });
```

- Fetched prompts are cached for 60 seconds (`cacheTtl`).
- If Splunk can't be reached, the last good copy is served. On a cold start, `fallback` is used.
- Chat prompts (arrays of `{ role, content }`) compile the same way.
- `setupPrompts()` also reads the `GENAI_SPLUNK_URL` and `GENAI_SPLUNK_TOKEN` environment variables.

---

## Exporters

### Choosing an exporter

| `exporter` | Sends to | Required options |
|---|---|---|
| `"splunk"` | Splunk HTTP Event Collector | `splunkUrl`, `splunkToken` |
| `"elasticsearch"` / `"es"` | Elasticsearch or OpenSearch bulk API | `esHosts` |
| `"otlp"` / `"opentelemetry"` | OpenTelemetry Collector, Jaeger, Tempo, Zipkin (OTLP/HTTP JSON) | `otlpEndpoint` |
| `"datadog"` | Datadog Logs API | `datadogApiKey` |
| `"prometheus"` | Prometheus Push Gateway (request, error and token counters) | `prometheusGateway` |
| `"loki"` | Grafana Loki | `lokiUrl` |
| `"cloudwatch"` / `"aws"` | AWS CloudWatch Logs | `cloudwatchLogGroup` (+ AWS credentials) |
| `"file"` | JSON Lines file, rotated at 100 MB | `filePath` |
| `"console"` | Terminal (colored) | |

### Examples

```ts
// Splunk
setupTelemetry({ workflowName: "my-app", exporter: "splunk",
  splunkUrl: "https://splunk:8088", splunkToken: "...", splunkIndex: "genai_traces" });

// Elasticsearch
setupTelemetry({ workflowName: "my-app", exporter: "elasticsearch",
  esHosts: ["https://es:9200"], esApiKey: "...", verifySsl: true });

// OpenTelemetry Collector
setupTelemetry({ workflowName: "my-app", exporter: "otlp",
  otlpEndpoint: "http://otel-collector:4318", otlpHeaders: { "x-api-key": "..." } });

// Datadog
setupTelemetry({ workflowName: "my-app", exporter: "datadog",
  datadogApiKey: process.env.DD_API_KEY, datadogSite: "datadoghq.eu" });
```

### Several backends at once

```ts
setupTelemetry({
  workflowName: "my-app",
  exporter: [
    { type: "splunk", url: "https://splunk:8088", token: "...", index: "genai_traces" },
    { type: "otlp", endpoint: "http://otel-collector:4318" },
    { type: "file", path: "traces.jsonl" },
  ],
  console: true, // also print to the terminal
});
```

### Exporter classes and custom exporters

Every exporter is also a class you can create yourself: `SplunkHECExporter`, `ElasticsearchExporter`, `OTLPExporter`, `DatadogExporter`, `PrometheusExporter`, `LokiExporter`, `CloudWatchExporter`, `FileExporter`, `ConsoleExporter`, `MultiExporter`.

```ts
import { setupTelemetry, SplunkHECExporter, BaseExporter, type SpanData } from "genai-telemetry";

setupTelemetry({
  workflowName: "my-app",
  exporter: new SplunkHECExporter({ hecUrl: "https://splunk:8088", hecToken: "...", batchSize: 50, flushInterval: 2 }),
});

// Your own backend: implement export(), resolve to true/false, never throw
class KafkaExporter extends BaseExporter {
  async export(span: SpanData): Promise<boolean> {
    await producer.send({ topic: "llm-traces", messages: [{ value: JSON.stringify(span) }] });
    return true;
  }
}
```

---

## Configuration reference

All options of `setupTelemetry()`:

| Option | Default | Description |
|---|---|---|
| `workflowName` | **required** | Name of your app or workflow, added to every span |
| `exporter` | `"console"` | Exporter name, exporter instance, or list of exporter configs |
| `serviceName` | `workflowName` | `service.name` for OTLP and Datadog |
| `environment` | | Added to every span, e.g. `"production"` |
| `release` | | Added to every span, e.g. your app version |
| `captureContent` | `false` | Record `prompt_text` / `response_text` |
| `maxContentLength` | `10000` | Max characters kept per input / output |
| `console` | `false` | Also print spans to the console |
| `filePath` | | Also write spans to this JSONL file |
| `batchSize` | `1` | Spans per request. `1` sends each span right away |
| `flushInterval` | `5` | Seconds between automatic flushes when batching |
| `verifySsl` | `false` | Verify TLS certificates (see note below) |
| `splunkUrl`, `splunkToken` | | Splunk HEC URL and token |
| `splunkIndex` / `splunkScoreIndex` | `genai_traces` / `genai_evals` | Splunk indexes for spans / scores |
| `esHosts`, `esIndex` | `["http://localhost:9200"]`, `genai-traces` | Elasticsearch hosts and index prefix (date appended) |
| `esApiKey` or `esUsername` + `esPassword` | | Elasticsearch auth |
| `otlpEndpoint`, `otlpHeaders` | `http://localhost:4318` | OTLP collector and extra headers |
| `datadogApiKey`, `datadogSite` | `datadoghq.com` | Datadog |
| `prometheusGateway` | `http://localhost:9091` | Prometheus Push Gateway |
| `lokiUrl`, `lokiTenantId` | `http://localhost:3100` | Grafana Loki |
| `cloudwatchLogGroup`, `cloudwatchRegion` | `/genai/traces`, `us-east-1` | AWS CloudWatch Logs |

> **TLS note:** `verifySsl` defaults to `false`, matching the Python SDK, so Splunk instances with self-signed certificates work out of the box. **Set `verifySsl: true` in production.**

Environment variables:

| Variable | Used for |
|---|---|
| `GENAI_SPLUNK_URL`, `GENAI_SPLUNK_TOKEN` | Prompt management (`setupPrompts` / `getPrompt`) |
| `GENAI_TELEMETRY_LOG_LEVEL` | SDK log level: `debug`, `info`, `warn` (default), `error`, `silent` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | CloudWatch exporter (or the normal AWS credential chain) |

---

## Span format

Every exporter sends the same flat JSON object. Field names are snake_case and identical to the Python SDK.

```json
{
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "span_id": "00f067aa0ba902b7",
  "parent_span_id": "a3ce929d0e0e4736",
  "span_type": "LLM",
  "name": "openai.chat.completions.create",
  "workflow_name": "support-bot",
  "timestamp": "2026-12-20T18:00:00.250Z",
  "duration_ms": 812.4,
  "status": "OK",
  "is_error": 0,
  "model_name": "gpt-4o",
  "model_provider": "openai",
  "input_tokens": 1203,
  "output_tokens": 96,
  "total_tokens": 1299,
  "session_id": "chat-42",
  "user_id": "user-7",
  "environment": "production"
}
```

| Field | Present on | Meaning |
|---|---|---|
| `trace_id`, `span_id`, `parent_span_id` | all | 32-hex trace id, 16-hex span id, parent (absent on root spans) |
| `span_type` | all | `LLM`, `EMBEDDING`, `RETRIEVER`, `TOOL`, `CHAIN`, `AGENT`, `SCORE` |
| `name`, `workflow_name` | all | Span name and your `workflowName` |
| `timestamp`, `duration_ms` | all | Start time (ISO 8601, UTC) and duration |
| `status`, `is_error` | all | `OK` / `ERROR` and `0` / `1` |
| `error_message`, `error_type` | errors | Error text and class name |
| `model_name`, `model_provider` | LLM | e.g. `gpt-4o`, `openai` |
| `input_tokens`, `output_tokens`, `total_tokens` | LLM | Token usage |
| `temperature`, `max_tokens` | LLM | Request settings, when set |
| `embedding_model` | EMBEDDING, RETRIEVER | Embedding model |
| `vector_store`, `documents_retrieved` | RETRIEVER | Store name and result count |
| `tool_name` | TOOL | Tool name |
| `agent_name`, `agent_type` | AGENT | Agent name and type |
| `prompt_name`, `prompt_version` | LLM | Prompt template used |
| `prompt_text`, `response_text` | any | Only with `captureContent` |
| `session_id`, `user_id`, `tags`, `metadata`, ... | any | Trace attributes |
| `score_name`, `score_value` / `score_string`, `score_data_type` | SCORE | Score events |

---

## Short-lived processes and serverless

Spans are exported asynchronously. A long-running server needs nothing extra. Scripts, CLIs, cron jobs and serverless functions should flush before they finish, or the last spans can be lost:

```ts
import { shutdownTelemetry, flushTelemetry } from "genai-telemetry";

// Script / CLI: at the very end
await shutdownTelemetry();

// AWS Lambda / Cloud Functions: at the end of every invocation
export const handler = async (event) => {
  try {
    return await ragAnswer(event.question);
  } finally {
    await flushTelemetry();
  }
};
```

---

## ESM, CommonJS and bundlers

Many SDKs ship two builds (ESM and CommonJS), and Node loads them as separate copies. `autoInstrument()` patches both copies, so tracing works whether your app uses `import` or `require`.

**Bundled apps** (webpack, esbuild, Next.js server bundles) inline the SDK into your bundle, where it can't be patched from outside. Pass the SDK in explicitly:

```ts
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

await autoInstrument({ modules: { openai: OpenAI, "@anthropic-ai/sdk": Anthropic } });
```

Or mark the SDKs as external in your bundler config. Manual wrappers (`traceLlm`, ...) always work, bundled or not.

---

## Coming from the Python SDK

The concepts, options and span format are the same. The API follows JavaScript conventions.

| Python | TypeScript |
|---|---|
| `setup_telemetry(workflow_name="x", splunk_url=...)` | `setupTelemetry({ workflowName: "x", splunkUrl: ... })` |
| `auto_instrument()` | `await autoInstrument()` |
| `@trace_llm(model_name="gpt-4o")` | `traceLlm({ modelName: "gpt-4o" })(fn)`, or `@traceLlm(...)` on a method |
| `with trace_context(session_id=...):` | `await traceContext({ session_id: ... }, async () => { ... })` |
| `with telemetry.start_span(...) as span:` | `await telemetry.startSpan(name, type, async (span) => { ... })` |
| `telemetry.send_span(span_type=..., name=...)` | `await telemetry.sendSpan({ span_type, name, ... })` |
| `score("x", 1, trace_id=tid)` | `await score("x", 1, { traceId: tid })` |
| `get_prompt("p", label="production")` | `await getPrompt("p", { label: "production" })` |
| `exporter.export(span)` returns `bool` | `await exporter.export(span)` resolves to `boolean` |

Differences worth knowing:

- Trace context uses Node's `AsyncLocalStorage` instead of `contextvars`.
- Auto-instrumented chains, agents and query engines are recorded as parent spans, so their LLM calls are linked as children.
- LlamaIndex LLM calls are traced through LlamaIndex's own events, which covers every LLM provider.
- OpenAI's Responses API (`responses.create`) is traced too.
- `shutdownTelemetry()` / `flushTelemetry()` exist because exports are asynchronous.

---

## Troubleshooting

**No spans show up.**
Make sure `setupTelemetry()` runs before your first traced call. Try `exporter: "console"` to rule out backend problems, and set `GENAI_TELEMETRY_LOG_LEVEL=debug` to see export errors. In scripts, call `await shutdownTelemetry()` before exiting.

**`autoInstrument()` returns `false` for a framework.**
The package isn't installed in your project, or it can't be resolved from your app's folder. Run `npm ls openai` (or the relevant package) to check.

**Auto-instrumented calls aren't traced in a bundled app.**
See [ESM, CommonJS and bundlers](#esm-commonjs-and-bundlers) and pass the SDK through `modules`.

**Token counts are 0.**
Return the full SDK response from `traceLlm` functions (or use `extractContent: true`). Streaming responses (`stream: true`) don't include usage, so their token counts are 0.

**`Call setupTelemetry() first`.**
A function wrapped with a `trace*` wrapper ran before setup. Move `setupTelemetry()` to the start of your app.

**Splunk returns 403 or certificate errors.**
Check the HEC token and that the target index is allowed for it. For self-signed certificates, leave `verifySsl` off or install the CA. In production, use a valid certificate with `verifySsl: true`.

**LangChain embeddings aren't traced.**
LangChain embedding classes implement their methods themselves, so there's nothing shared to patch. Wrap the call with `traceEmbedding("model-name")`.

---

## Development

```bash
git clone https://github.com/sentrova/typescript-sdk.git
cd typescript-sdk
npm install

npm run typecheck            # TypeScript
npm run typecheck:examples   # examples, including decorator syntax
npm test                     # vitest
npm run build                # dist/: ESM + CommonJS + type declarations
npm run smoke                # quick check of the built package
```

The tests include unit tests, exporter tests against a local HTTP server, and tests against the real OpenAI, Anthropic, Gemini, LangChain and LlamaIndex SDKs with their HTTP calls stubbed. Development needs Node 22+, while the published package runs on Node 20+.

Runnable examples are in [`examples/`](examples):

```bash
npx tsx --tsconfig tsconfig.examples.json examples/rag-pipeline.ts   # runs offline, prints spans
```

| Example | Shows |
|---|---|
| `auto-instrument.ts` | Zero-code tracing of OpenAI calls to Splunk |
| `rag-pipeline.ts` | Manual wrappers, trace context and scores (offline) |
| `class-decorators.ts` | Method decorators on an agent class |
| `multi-exporter.ts` | Sending to several backends at once |
| `prompts.ts` | Fetching versioned prompts from Splunk |

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

[Apache-2.0](LICENSE) © Kamal Singh Bisht
