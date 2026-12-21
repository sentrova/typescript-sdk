/**
 * GenAI Telemetry - Observability SDK for LLM Applications (TypeScript / Node.js)
 * ==============================================================================
 *
 * A platform-agnostic telemetry library for tracing GenAI/LLM applications.
 * Supports multiple backends: Splunk, Elasticsearch, OpenTelemetry, Datadog,
 * Prometheus, Grafana Loki, AWS CloudWatch, and more.
 *
 * Quick start (zero-code auto-instrumentation):
 *
 *   import { setupTelemetry, autoInstrument } from "genai-telemetry";
 *
 *   setupTelemetry({
 *     workflowName: "my-app",
 *     exporter: "splunk",
 *     splunkUrl: "http://splunk:8088",
 *     splunkToken: "your-token",
 *   });
 *   await autoInstrument();
 *
 *   const client = new OpenAI();
 *   await client.chat.completions.create({...});   // automatically traced
 *
 * Manual instrumentation:
 *
 *   const chat = traceLlm({ modelName: "gpt-4o", modelProvider: "openai" })(
 *     async (message: string) => client.chat.completions.create({...}));
 *
 * Author: Kamal Singh Bisht
 * License: Apache-2.0
 */

export { VERSION, AUTHOR } from "./version.js";

// Core
export {
  GenAITelemetry,
  setupTelemetry,
  getTelemetry,
  getTelemetryOrNull,
  shutdownTelemetry,
  flushTelemetry,
  createExporter,
  traceContext,
  updateCurrentTrace,
  updateCurrentSpan,
  getCurrentTraceId,
  getCurrentSpanId,
  score,
  truncateContent,
  TRACE_ATTRIBUTE_KEYS,
  type GenAITelemetryOptions,
  type SetupTelemetryOptions,
  type ExporterConfig,
  type ExporterType,
  type TraceAttributes,
  type ScoreOptions,
  type ScoreDataType,
  type RunHooks,
} from "./core/telemetry.js";
export { Span, type SpanType, type SpanFields, type SpanInit } from "./core/span.js";
export { ActiveSpan } from "./core/context.js";
export {
  Prompt,
  PromptClient,
  setupPrompts,
  getPrompt,
  type PromptBody,
  type ChatMessage,
  type PromptClientOptions,
  type GetPromptOptions,
} from "./core/prompts.js";
export {
  traceLlm,
  traceEmbedding,
  traceRetrieval,
  traceTool,
  traceChain,
  traceAgent,
  type TraceWrapper,
  type TraceLlmOptions,
  type TraceEmbeddingOptions,
  type TraceRetrievalOptions,
  type TraceToolOptions,
  type TraceChainOptions,
  type TraceAgentOptions,
} from "./core/decorators.js";
export { extractTokensFromResponse, extractContentFromResponse } from "./core/utils.js";

// Auto-instrumentation
export {
  autoInstrument,
  uninstrument,
  getInstrumentedFrameworks,
  isInstrumented,
  instrument,
  instrumentAll,
  BaseInstrumentor,
  type AutoInstrumentOptions,
  type FrameworkName,
  type ModuleOverrides,
} from "./instrumentation/index.js";

// Exporters
export * from "./exporters/index.js";

// Logging
export { setLogger, type Logger } from "./logger.js";
