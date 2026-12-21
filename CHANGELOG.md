# Changelog

All notable changes to this project are documented here. The version number
follows the Python `genai-telemetry` SDK this package is ported from.

## 1.3.0 (unreleased)

First TypeScript / Node.js release, ported from the Python SDK 1.3.0.

- `setupTelemetry`, `traceContext`, `updateCurrentTrace`, `updateCurrentSpan`, `score`
- Wrappers that also work as method decorators: `traceLlm`, `traceEmbedding`, `traceRetrieval`, `traceTool`, `traceChain`, `traceAgent`
- Auto-instrumentation for `openai`, `@anthropic-ai/sdk`, `@google/genai`, `@google/generative-ai`, LangChain.js and LlamaIndex.TS, patching both the ESM and CommonJS builds
- Exporters: Splunk HEC, Elasticsearch, OTLP/HTTP, Datadog, Prometheus Push Gateway, Grafana Loki, AWS CloudWatch, file (JSONL), console, multi
- Prompt management client for the GenAI Observability Splunk app
- Additions over the Python SDK: OpenAI Responses API tracing; auto-instrumented chains, agents and query engines run as parent spans; LlamaIndex LLM calls traced through LlamaIndex events; `shutdownTelemetry()` / `flushTelemetry()` for short-lived processes; `setLogger()`
