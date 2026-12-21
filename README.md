# genai-telemetry (TypeScript / Node.js)

[![CI](https://github.com/rootiq-ai/genai-telemetry-js/actions/workflows/ci.yml/badge.svg)](https://github.com/rootiq-ai/genai-telemetry-js/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/genai-telemetry.svg)](https://www.npmjs.com/package/genai-telemetry)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Tracing for LLM apps in Node.js. It records every model call, retrieval, tool call, chain and agent step (timing, tokens, errors, and optionally the prompt and response) and sends it to the backend you already run: **Splunk, Elasticsearch, OpenTelemetry, Datadog, Prometheus, Grafana Loki, AWS CloudWatch**, a JSONL file or the console.

This is the TypeScript port of the `genai-telemetry` Python SDK. Both produce the same span format, so the Splunk GenAI Observability app and your dashboards work with either.

- **Zero-code tracing** for the OpenAI, Anthropic and Google Gemini SDKs, LangChain.js and LlamaIndex.TS
- **Wrappers / decorators** (`traceLlm`, `traceChain`, `traceAgent`, ...) for your own code
- **Nested traces** that follow `await`, so an LLM call inside a chain shows up as its child
- **Trace attributes and scores**: session, user, tags, metadata, user feedback, eval results
- **Prompt management** with versioned prompts from Splunk
- **No runtime dependencies.** Node 20+, ESM and CommonJS, full TypeScript types

## Install

```bash
npm install genai-telemetry
```

## Quick start: zero-code tracing

```ts
import OpenAI from "openai";
import { setupTelemetry, autoInstrument } from "genai-telemetry";

setupTelemetry({
  workflowName: "my-app",
  exporter: "splunk",
  splunkUrl: "http://splunk:8088",
  splunkToken: process.env.SPLUNK_HEC_TOKEN,
});
await autoInstrument();

const client = new OpenAI();
await client.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Hello!" }],
}); // traced: model, tokens, latency, errors
```

`autoInstrument()` patches whichever of these are installed:

| Framework | Package | What gets traced |
|---|---|---|
| OpenAI | `openai` | `chat.completions.create`, `responses.create`, `embeddings.create` |
| Anthropic | `@anthropic-ai/sdk` | `messages.create` |
| Google | `@google/genai`, `@google/generative-ai` | `generateContent`, `embedContent` |
| LangChain.js | `@langchain/core`, `langchain` | chat models, LLMs, LCEL chains (`RunnableSequence`), retrievers, tools, `AgentExecutor` |
| LlamaIndex.TS | `@llamaindex/core` / `llamaindex` | query engines, retrievers, embeddings, and LLM calls from any provider |

Pick or skip frameworks with `autoInstrument({ frameworks: ["openai"] })` or `autoInstrument({ exclude: ["langchain"] })`. Undo it with `uninstrument()`.

## Tracing your own code

Each `trace*` function returns a wrapper. Wrap a function with it:

```ts
import { traceChain, traceLlm, traceRetrieval } from "genai-telemetry";

const search = traceRetrieval({ vectorStore: "pinecone" })(async (q: string) => index.query(q));

// Return the FULL response so token counts are captured.
// Use extractContent: true if you want just the text back.
const generate = traceLlm({ modelName: "gpt-4o", modelProvider: "openai" })(
  async (question: string, docs: string[]) =>
    client.chat.completions.create({ model: "gpt-4o", messages: buildMessages(question, docs) }),
);

const answer = traceChain("rag")(async (question: string) => {
  const docs = await search(question);
  const res = await generate(question, docs);
  return res.choices[0].message.content;
});
```

`answer()` produces one trace: a `CHAIN` span with `RETRIEVER` and `LLM` children. The outermost traced call starts a new trace, and anything traced inside it (including auto-instrumented SDK calls) joins it.

The same wrappers work as method decorators, with TypeScript 5 standard decorators or `experimentalDecorators`:

```ts
class SupportAgent {
  @traceTool("lookup_order")
  async lookupOrder(id: string) { /* ... */ }

  @traceAgent({ agentName: "support", agentType: "tool-calling" })
  async handle(message: string) { /* ... */ }
}
```

| Wrapper | Span type | Main options |
|---|---|---|
| `traceLlm` | `LLM` | `modelName`, `modelProvider`, `extractContent`, `promptName`, `promptVersion` |
| `traceEmbedding` | `EMBEDDING` | `model` |
| `traceRetrieval` | `RETRIEVER` | `vectorStore`, `embeddingModel` |
| `traceTool` | `TOOL` | `toolName` |
| `traceChain` | `CHAIN` | `name` |
| `traceAgent` | `AGENT` | `agentName`, `agentType` |

Call `setupTelemetry()` before calling a wrapped function. As in the Python SDK, calling one before setup throws. (Auto-instrumented SDK calls made before setup are just passed through.)

All of them also take `name` (span name, defaults to the function name) and `captureContent`. Each accepts a string for its main option, e.g. `traceLlm("gpt-4o")` or `traceTool("search")`.

For full control, `getTelemetry().startSpan(name, type, async (span) => { ... })` gives you a `Span` to fill in, and `getTelemetry().sendSpan({...})` sends a finished span directly.

## Sessions, users, tags and scores

```ts
import { traceContext, updateCurrentTrace, score, getCurrentTraceId } from "genai-telemetry";

await traceContext({ session_id: chatId, user_id: user.id, tags: ["beta"] }, async () => {
  const reply = await answer(question);
  updateCurrentTrace({ metadata: { plan: "pro" } });
  await score("correctness", 0.8);          // NUMERIC, current trace
});

// Later, e.g. when the user clicks thumbs-up:
await score("user_feedback", true, { traceId, comment: "Helpful" }); // BOOLEAN
await score("tone", "friendly", { traceId });                         // CATEGORICAL
```

Everything traced inside `traceContext` shares one trace id, and every span carries the session, user and tags. In Splunk, scores go to their own index (`genai_evals` by default).

## Recording prompts and responses

Content capture is **off by default** because prompts often contain personal data. Turn it on globally or per wrapper:

```ts
setupTelemetry({ workflowName: "my-app", exporter: "console", captureContent: true, maxContentLength: 10_000 });
const chat = traceLlm({ modelName: "gpt-4o", captureContent: false })(fn); // override per wrapper
```

Inputs are stored as `prompt_text` and outputs as `response_text`, cut to `maxContentLength` characters. Embedding vectors are never stored; only their count is.

## Prompt management (Splunk)

```ts
import { setupPrompts, getPrompt } from "genai-telemetry";

setupPrompts({ splunkUrl: "https://splunk:8089", token: process.env.SPLUNK_TOKEN });
const prompt = await getPrompt("support-answer", { label: "production", fallback: "Answer: {{question}}" });
const text = prompt.compile({ question: "How do I reset my password?" });
```

Prompts are cached for 60 seconds. If Splunk is unreachable, the last good copy is served, then the `fallback`. `setupPrompts()` also reads `GENAI_SPLUNK_URL` and `GENAI_SPLUNK_TOKEN`.

## Exporters

Pick one by name in `setupTelemetry`:

| `exporter` | Options |
|---|---|
| `"splunk"` | `splunkUrl`, `splunkToken`, `splunkIndex` (`genai_traces`), `splunkScoreIndex` (`genai_evals`) |
| `"elasticsearch"` / `"es"` | `esHosts`, `esIndex` (`genai-traces`, date appended), `esApiKey` or `esUsername` + `esPassword` |
| `"otlp"` / `"opentelemetry"` | `otlpEndpoint` (`http://localhost:4318`), `otlpHeaders` |
| `"datadog"` | `datadogApiKey`, `datadogSite` (`datadoghq.com`) |
| `"prometheus"` | `prometheusGateway` (`http://localhost:9091`) |
| `"loki"` | `lokiUrl` (`http://localhost:3100`), `lokiTenantId` |
| `"cloudwatch"` / `"aws"` | `cloudwatchLogGroup`, `cloudwatchRegion`; needs `npm install @aws-sdk/client-cloudwatch-logs` |
| `"file"` | `filePath` (JSONL, rotates at 100 MB) |
| `"console"` | (none) |

Common options: `batchSize` (default 1, which sends each span right away), `flushInterval` (seconds), `verifySsl`, `console: true` (also print), `filePath` (also write a file), `environment` and `release` (tag every span).

To send to several backends at once, pass a list:

```ts
setupTelemetry({
  workflowName: "my-app",
  exporter: [
    { type: "splunk", url: "http://splunk:8088", token: "..." },
    { type: "otlp", endpoint: "http://otel-collector:4318" },
    { type: "console" },
  ],
});
```

You can also pass an exporter instance (`new SplunkHECExporter({...})`) or write your own by extending `BaseExporter` and implementing `async export(span)`.

> **TLS:** `verifySsl` defaults to `false` in `setupTelemetry`, as in the Python SDK, so self-signed Splunk certificates work out of the box. Set `verifySsl: true` in production.

### Short-lived scripts and serverless

Exports are asynchronous. In a script, CLI or Lambda handler, flush before the process exits:

```ts
await shutdownTelemetry(); // or: await flushTelemetry() at the end of each Lambda invocation
```

Long-running servers don't need this. Batched spans are also flushed on a timer and when Node is about to exit normally.

## Span format

Every exporter sends the same flat JSON object:

```json
{
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "span_id": "00f067aa0ba902b7",
  "parent_span_id": "a3ce929d0e0e4736",
  "span_type": "LLM",
  "name": "openai.chat.completions.create",
  "workflow_name": "my-app",
  "timestamp": "2026-12-20T18:00:00.250Z",
  "duration_ms": 812.4,
  "status": "OK",
  "is_error": 0,
  "model_name": "gpt-4o",
  "model_provider": "openai",
  "input_tokens": 120,
  "output_tokens": 18,
  "total_tokens": 138,
  "session_id": "chat-42",
  "user_id": "user-7"
}
```

Failed calls add `status: "ERROR"`, `is_error: 1`, `error_message` and `error_type`.

## Coming from the Python SDK

The concepts and span format are the same. The API follows JavaScript conventions:

| Python | TypeScript |
|---|---|
| `setup_telemetry(workflow_name="x", splunk_url=...)` | `setupTelemetry({ workflowName: "x", splunkUrl: ... })` |
| `auto_instrument()` | `await autoInstrument()` |
| `@trace_llm(model_name="gpt-4o")` | `traceLlm({ modelName: "gpt-4o" })(fn)` or `@traceLlm(...)` on a method |
| `with trace_context(session_id=...):` | `await traceContext({ session_id: ... }, async () => { ... })` |
| `with telemetry.start_span(...) as span:` | `telemetry.startSpan(name, type, (span) => { ... })` |
| `telemetry.send_span(span_type=..., name=...)` | `telemetry.sendSpan({ span_type, name, ... })` |
| `score("x", 1, trace_id=tid)` | `await score("x", 1, { traceId: tid })` |
| `get_prompt("p", label="production")` | `await getPrompt("p", { label: "production" })` |
| `exporter.export(span)` returns `bool` | `await exporter.export(span)` returns `boolean` (never throws) |

Span fields and trace attributes keep their snake_case names (`session_id`, `model_name`, ...) so the data matches what the Python SDK sends.

A few things differ because Node works differently:

- **Context** uses `AsyncLocalStorage` instead of `contextvars`. Concurrent requests get separate traces automatically.
- **Auto-instrumented chains, agents and LlamaIndex query engines run as parent spans**, so the LLM calls inside them are linked as children.
- **LlamaIndex LLM calls** are traced through LlamaIndex's own events, which covers every LLM provider.
- **ESM and CommonJS:** many SDKs ship both builds, and they are separate copies. `autoInstrument()` patches both, so it works whether your app uses `import` or `require`. With a bundler (webpack, esbuild) the SDK is inlined into your bundle and can't be patched from outside. In that case, pass the SDK in yourself: `autoInstrument({ modules: { openai: OpenAI } })`.

## Logging

The SDK logs only warnings and errors, prefixed with `[genai-telemetry]`. Change the level with `GENAI_TELEMETRY_LOG_LEVEL=debug|info|warn|error|silent`, or send the messages to your own logger with `setLogger(pinoLogger)`.

## Development

```bash
npm install
npm run typecheck   # tsc
npm test            # vitest: unit tests, exporters against a local HTTP server, real SDKs with stubbed HTTP
npm run build       # tsup -> dist/ (ESM + CJS + .d.ts)
```

Examples are in [`examples/`](examples). Run one with `npx tsx --tsconfig tsconfig.examples.json examples/rag-pipeline.ts`.

## License

Apache-2.0 © Kamal Singh Bisht
