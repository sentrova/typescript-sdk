/**
 * Wrappers ("decorators") for tracing LLM operations.
 *
 * Every wrapper opens a span *before* the wrapped function runs and closes it
 * afterwards, so anything traced inside (another wrapper, or an
 * auto-instrumented LLM call) is recorded as a child span. The outermost span
 * starts a new trace. Sync and async functions are both supported.
 *
 * Each trace* function returns a wrapper you can use in three ways:
 *
 * @example
 * // 1. Wrap a function
 * const chat = traceLlm({ modelName: "gpt-4o" })(async (msg: string) =>
 *   client.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: msg }] }));
 *
 * // 2. TypeScript 5 method decorator
 * class Bot {
 *   @traceLlm({ modelName: "gpt-4o" })
 *   async chat(msg: string) { ... }
 * }
 *
 * // 3. Legacy decorator (experimentalDecorators: true) - same syntax as 2.
 */
import { extractContentFromResponse, extractTokensFromResponse } from "./utils.js";
import { getTelemetry } from "./telemetry.js";
import type { ActiveSpan } from "./context.js";
import type { SpanType } from "./span.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

/** Works as a higher-order function, a TS 5 method decorator and a legacy decorator. */
export interface TraceWrapper {
  <F extends AnyFn>(fn: F, context?: unknown): F;
  (target: object, propertyKey: string | symbol, descriptor: PropertyDescriptor): PropertyDescriptor;
}

export interface BaseTraceOptions {
  /** Span name (defaults to the function name). */
  name?: string;
  /**
   * Record input/output as prompt_text/response_text. Defaults to the
   * captureContent setting of setupTelemetry().
   */
  captureContent?: boolean;
}

/** Function arguments as recorded in prompt_text. A single argument is kept as-is so simple prompts read naturally. */
function inputsOf(args: unknown[]): unknown {
  if (args.length === 0) return null;
  if (args.length === 1) return args[0];
  return args;
}

function traced(
  spanType: SpanType,
  name: string | undefined,
  fields: Record<string, unknown>,
  capture: boolean | undefined,
  hooks: {
    onResult?: (result: any) => Record<string, unknown> | undefined;
    outputOf?: (result: any) => unknown;
    transform?: (result: any) => unknown;
  } = {},
): TraceWrapper {
  const cleanFields = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null));

  const wrap = <F extends AnyFn>(fn: F, fallbackName?: string): F => {
    const spanName = name || fallbackName || fn.name || "anonymous";
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const telemetry = getTelemetry();
      const doCapture = capture ?? telemetry.captureContent;
      const result = telemetry.run(spanName, spanType, () => fn.apply(this, args), {
        fields: cleanFields,
        onStart: (span: ActiveSpan) => {
          if (doCapture) span.attributes.prompt_text = telemetry.content(inputsOf(args));
        },
        onResult: hooks.onResult,
        onSuccess: (span: ActiveSpan, res: unknown) => {
          if (!doCapture) return;
          let out: unknown = res;
          try {
            out = hooks.outputOf ? hooks.outputOf(res) : res;
          } catch {
            out = res;
          }
          span.attributes.response_text = telemetry.content(out);
        },
      });
      if (!hooks.transform) return result;
      const transform = hooks.transform;
      return result && typeof (result as PromiseLike<unknown>).then === "function"
        ? (result as Promise<unknown>).then(transform)
        : transform(result);
    };
    Object.defineProperty(wrapped, "name", { value: fn.name, configurable: true });
    return wrapped as unknown as F;
  };

  function decorator(...a: unknown[]): unknown {
    // Legacy decorator: (target, key, descriptor)
    if (a.length === 3 && a[2] && typeof (a[2] as PropertyDescriptor).value === "function") {
      const descriptor = a[2] as PropertyDescriptor;
      descriptor.value = wrap(descriptor.value, String(a[1]));
      return descriptor;
    }
    // TS 5 decorator: (method, context) - or a plain function call: (fn)
    const fn = a[0] as AnyFn;
    if (typeof fn !== "function") throw new TypeError("trace wrapper expects a function");
    const ctx = a[1] as { kind?: string; name?: string | symbol } | undefined;
    return wrap(fn, ctx && ctx.kind === "method" ? String(ctx.name) : undefined);
  }
  return decorator as TraceWrapper;
}

export interface TraceLlmOptions extends BaseTraceOptions {
  /** Name of the model (e.g. "gpt-4o", "claude-opus-5-5"). */
  modelName: string;
  /** Provider name (default "openai"). */
  modelProvider?: string;
  /** If true, return just the content string while still capturing token metrics. */
  extractContent?: boolean;
  /** Name of the prompt template used (shown on the Prompts page). */
  promptName?: string;
  /** Version of that prompt template. */
  promptVersion?: string | number;
}

/**
 * Trace LLM calls.
 *
 * IMPORTANT: To capture token usage, return the FULL response object from the
 * LLM client, not just `response.choices[0].message.content`. Use
 * `extractContent: true` if you want the string back.
 *
 * @example
 * const chat = traceLlm({ modelName: "gpt-4o", modelProvider: "openai",
 *                         promptName: "support-answer", promptVersion: 3 })(
 *   async (message: string) => client.chat.completions.create({
 *     model: "gpt-4o", messages: [{ role: "user", content: message }] }));  // return FULL response
 */
export function traceLlm(options: TraceLlmOptions | string): TraceWrapper {
  const o: TraceLlmOptions = typeof options === "string" ? { modelName: options } : options;
  const provider = o.modelProvider ?? "openai";
  return traced(
    "LLM",
    o.name,
    {
      model_name: o.modelName,
      model_provider: provider,
      prompt_name: o.promptName,
      prompt_version: o.promptVersion !== undefined && o.promptVersion !== null ? String(o.promptVersion) : undefined,
    },
    o.captureContent,
    {
      onResult: (result) => {
        const [inputTokens, outputTokens] = extractTokensFromResponse(result);
        return { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
      },
      outputOf: (result) => {
        if (typeof result === "string") return result;
        const text = extractContentFromResponse(result, provider);
        return text ? text : result;
      },
      transform: o.extractContent ? (r) => extractContentFromResponse(r, provider) : undefined,
    },
  );
}

export interface TraceEmbeddingOptions extends BaseTraceOptions {
  model: string;
}

/** Trace embedding calls. */
export function traceEmbedding(options: TraceEmbeddingOptions | string): TraceWrapper {
  const o: TraceEmbeddingOptions = typeof options === "string" ? { model: options } : options;
  return traced("EMBEDDING", o.name, { embedding_model: o.model }, o.captureContent, {
    onResult: (result) => {
      const usage = result && typeof result === "object" ? (result as any).usage : undefined;
      const tokens = Number(usage?.prompt_tokens) || Number(usage?.total_tokens) || 0;
      return tokens ? { input_tokens: tokens } : {};
    },
    // Vectors are not useful to store; record only their count.
    outputOf: (result) => {
      const data = result && typeof result === "object" && "data" in result ? (result as any).data : result;
      return Array.isArray(data) ? `${data.length} embedding(s)` : "embedding";
    },
  });
}

export interface TraceRetrievalOptions extends BaseTraceOptions {
  vectorStore: string;
  embeddingModel?: string;
}

/** Trace retrieval calls. Returns an array to have documents_retrieved filled in. */
export function traceRetrieval(options: TraceRetrievalOptions | string): TraceWrapper {
  const o: TraceRetrievalOptions = typeof options === "string" ? { vectorStore: options } : options;
  return traced(
    "RETRIEVER",
    o.name,
    { vector_store: o.vectorStore, embedding_model: o.embeddingModel },
    o.captureContent,
    { onResult: (result) => ({ documents_retrieved: Array.isArray(result) ? result.length : 0 }) },
  );
}

export interface TraceToolOptions extends BaseTraceOptions {
  toolName: string;
}

/** Trace tool calls. */
export function traceTool(options: TraceToolOptions | string): TraceWrapper {
  const o: TraceToolOptions = typeof options === "string" ? { toolName: options } : options;
  return traced("TOOL", o.name, { tool_name: o.toolName }, o.captureContent);
}

export interface TraceChainOptions {
  name: string;
  captureContent?: boolean;
}

/**
 * Trace chain/pipeline calls. The outermost traced call starts a new trace;
 * nested calls stay in the same trace.
 */
export function traceChain(options: TraceChainOptions | string): TraceWrapper {
  const o: TraceChainOptions = typeof options === "string" ? { name: options } : options;
  return traced("CHAIN", o.name, {}, o.captureContent);
}

export interface TraceAgentOptions extends BaseTraceOptions {
  agentName: string;
  agentType?: string;
}

/** Trace agent calls. */
export function traceAgent(options: TraceAgentOptions | string): TraceWrapper {
  const o: TraceAgentOptions = typeof options === "string" ? { agentName: options } : options;
  return traced("AGENT", o.name, { agent_name: o.agentName, agent_type: o.agentType }, o.captureContent);
}
