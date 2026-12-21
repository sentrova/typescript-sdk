/**
 * Main telemetry manager and setup functions.
 */
import { performance } from "node:perf_hooks";
import { BaseExporter, type SpanData } from "../exporters/base.js";
import { CloudWatchExporter } from "../exporters/cloudwatch.js";
import { ConsoleExporter } from "../exporters/console.js";
import { DatadogExporter } from "../exporters/datadog.js";
import { ElasticsearchExporter } from "../exporters/elasticsearch.js";
import { FileExporter } from "../exporters/file.js";
import { LokiExporter } from "../exporters/loki.js";
import { MultiExporter } from "../exporters/multi.js";
import { OTLPExporter } from "../exporters/otlp.js";
import { PrometheusExporter } from "../exporters/prometheus.js";
import { SplunkHECExporter } from "../exporters/splunk.js";
import {
  ActiveSpan,
  childContext,
  currentContext,
  currentSpan as ctxCurrentSpan,
  mutableContext,
  storage,
  type TelemetryContext,
} from "./context.js";
import { errorMessage, errorName, isThenable, newSpanId, newTraceId, nowIso, roundMs } from "./ids.js";
import { Span, type SpanFields, type SpanType } from "./span.js";

/**
 * Trace-level attributes copied onto every span in the trace (Langfuse-style
 * trace attributes).
 */
export const TRACE_ATTRIBUTE_KEYS = [
  "session_id", "user_id", "tags", "metadata", "trace_name",
  "environment", "release", "version",
] as const;

export interface TraceAttributes {
  session_id?: string;
  user_id?: string;
  tags?: string | string[];
  metadata?: Record<string, unknown>;
  trace_name?: string;
  environment?: string;
  release?: string;
  version?: string;
  [key: string]: unknown;
}

/** Serialize a value to text and cut it to `limit` characters. */
export function truncateContent(value: unknown, limit: number): string | null {
  if (value === undefined || value === null) return null;
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  if (limit && text.length > limit) {
    return text.slice(0, limit) + `... [truncated ${text.length - limit} chars]`;
  }
  return text;
}

/** Hooks used by run(): what to record when the wrapped function finishes. */
export interface RunHooks<T> {
  /** Fields added to the span on success and on error. */
  fields?: Record<string, unknown>;
  /** Extra fields computed from the result. Errors here are ignored. */
  onResult?: (result: T) => Record<string, unknown> | undefined;
  /** Called when the span starts (e.g. to record prompt_text). */
  onStart?: (span: ActiveSpan) => void;
  /** Called on success before the span is exported (e.g. to record response_text). */
  onSuccess?: (span: ActiveSpan, result: T) => void;
}

const spanContexts = new WeakMap<ActiveSpan, TelemetryContext>();

/** Export without ever rejecting (a custom exporter that throws must not crash the app). */
function safeExport(exporter: BaseExporter, data: SpanData): Promise<boolean> {
  try {
    return Promise.resolve(exporter.export(data)).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

export interface GenAITelemetryOptions {
  workflowName: string;
  exporter: BaseExporter;
  serviceName?: string;
  environment?: string;
  release?: string;
  captureContent?: boolean;
  maxContentLength?: number;
}

/** Main telemetry manager. */
export class GenAITelemetry {
  workflowName: string;
  serviceName: string;
  exporter: BaseExporter;
  environment?: string;
  release?: string;
  captureContent: boolean;
  maxContentLength: number;

  constructor(opts: GenAITelemetryOptions) {
    this.workflowName = opts.workflowName;
    this.serviceName = opts.serviceName ?? opts.workflowName;
    this.exporter = opts.exporter;
    this.environment = opts.environment;
    this.release = opts.release;
    this.captureContent = opts.captureContent ?? false;
    this.maxContentLength = opts.maxContentLength ?? 10000;
  }

  // ------------------------------------------------------------------ trace
  /** Id of the current trace. Outside any trace, one is created for the next top-level span. */
  get traceId(): string {
    const ctx = mutableContext();
    if (!ctx.trace.traceId) ctx.trace.traceId = newTraceId();
    return ctx.trace.traceId;
  }

  set traceId(value: string) {
    mutableContext().trace.traceId = value;
  }

  get spanStack(): ActiveSpan[] {
    return [...currentContext().stack];
  }

  /**
   * Start a new trace. Does nothing while a span is active, so a traced chain
   * or agent called inside another trace stays part of that trace.
   */
  newTrace(): string {
    if (currentContext().stack.length) return this.traceId;
    const ctx = mutableContext();
    ctx.trace.attrs = null;
    ctx.trace.traceId = newTraceId();
    return ctx.trace.traceId;
  }

  currentSpan(): ActiveSpan | undefined {
    return ctxCurrentSpan();
  }

  traceAttributes(ctx: TelemetryContext = currentContext()): Record<string, unknown> {
    const attrs: Record<string, unknown> = { ...(ctx.trace.attrs ?? {}) };
    if (this.environment && !("environment" in attrs)) attrs.environment = this.environment;
    if (this.release && !("release" in attrs)) attrs.release = this.release;
    return attrs;
  }

  /**
   * Set trace attributes (session_id, user_id, tags, metadata, ...) for the
   * current trace. Tags are merged; metadata objects are merged.
   */
  updateTrace(attributes: TraceAttributes): void {
    const trace = mutableContext().trace;
    const attrs: Record<string, unknown> = { ...(trace.attrs ?? {}) };
    for (const [k, v] of Object.entries(attributes)) {
      if (v === undefined || v === null) continue;
      if (k === "tags") {
        const tags = Array.isArray(attrs.tags) ? [...(attrs.tags as string[])] : [];
        for (const t of typeof v === "string" ? [v] : (v as string[])) {
          if (!tags.includes(t)) tags.push(t);
        }
        attrs.tags = tags;
      } else if (k === "metadata" && typeof v === "object" && !Array.isArray(v)) {
        attrs.metadata = { ...((attrs.metadata as Record<string, unknown>) ?? {}), ...(v as Record<string, unknown>) };
      } else {
        attrs[k] = v;
      }
    }
    trace.attrs = attrs;
  }

  // ------------------------------------------------------------------ spans
  /**
   * Open a span. Starts a new trace if this is the outermost span. Run code
   * "inside" it with runInSpan() so nested spans get it as their parent, and
   * finish it with endSpan(). Most code should use run(), the trace* wrappers
   * or startSpan() instead, which do all three.
   */
  beginSpan(name: string, spanType: SpanType): ActiveSpan {
    const parent = currentContext();
    const top = parent.stack.length ? parent.stack[parent.stack.length - 1]! : undefined;
    const span = new ActiveSpan(name, spanType, top ? top.spanId : null);
    spanContexts.set(span, childContext(span, parent));
    return span;
  }

  /** Run `fn` with `span` as the current span. */
  runInSpan<T>(span: ActiveSpan, fn: () => T): T {
    const ctx = spanContexts.get(span);
    return ctx ? storage.run(ctx, fn) : fn();
  }

  /** Export a span opened with beginSpan(). */
  endSpan(span: ActiveSpan, durationMs: number, fields: Record<string, unknown> = {}): Promise<boolean> {
    const ctx = spanContexts.get(span) ?? currentContext();
    spanContexts.delete(span);
    return this.sendInContext(ctx, {
      ...fields,
      ...span.attributes,
      span_type: span.spanType,
      name: span.name,
      duration_ms: durationMs,
      span_id: span.spanId,
      parent_span_id: span.parentSpanId,
      trace_id: ctx.trace.traceId,
      timestamp: span.startTime.toISOString(),
    });
  }

  /**
   * Run `fn` in a new span and export it when `fn` finishes. Works with sync
   * and async functions: when `fn` returns a promise, the span ends when it
   * settles, and the same promise object is returned (so SDK promise
   * subclasses keep their extra methods).
   */
  run<T>(name: string, spanType: SpanType, fn: (span: ActiveSpan) => T, hooks: RunHooks<Awaited<T>> = {}): T {
    const span = this.beginSpan(name, spanType);
    const start = performance.now();
    const fields = Object.fromEntries(Object.entries(hooks.fields ?? {}).filter(([, v]) => v !== undefined && v !== null));
    try {
      hooks.onStart?.(span);
    } catch {
      /* never let telemetry break the app */
    }

    const ok = (result: Awaited<T>) => {
      const extra: Record<string, unknown> = { ...fields };
      if (hooks.onResult) {
        try {
          Object.assign(extra, hooks.onResult(result) ?? {});
        } catch {
          /* ignore */
        }
      }
      try {
        hooks.onSuccess?.(span, result);
      } catch {
        /* ignore */
      }
      void this.endSpan(span, roundMs(performance.now() - start), extra);
    };
    const fail = (e: unknown) => {
      void this.endSpan(span, roundMs(performance.now() - start), {
        ...fields,
        status: "ERROR",
        is_error: 1,
        error_message: errorMessage(e),
        error_type: errorName(e),
      });
    };

    let result: T;
    try {
      result = this.runInSpan(span, () => fn(span));
    } catch (e) {
      fail(e);
      throw e;
    }
    if (isThenable(result)) {
      (result as PromiseLike<Awaited<T>>).then(ok, fail);
      return result;
    }
    ok(result as Awaited<T>);
    return result;
  }

  /** Serialize input/output for prompt_text / response_text. */
  content(value: unknown): string | null {
    return truncateContent(value, this.maxContentLength);
  }

  /**
   * Run `fn` with a Span object you can fill in (tokens, attributes, ...).
   * The span is exported when `fn` returns or its promise settles.
   *
   * @example
   * await telemetry.startSpan("rerank", "TOOL", async (span) => {
   *   span.setAttribute("candidates", docs.length);
   *   return rerank(docs);
   * });
   */
  startSpan<T>(name: string, spanType: SpanType, fn: (span: Span) => T, fields: SpanFields = {}): T {
    const parent = currentContext();
    const top = parent.stack.length ? parent.stack[parent.stack.length - 1]! : undefined;
    const holder = new ActiveSpan(name, spanType, top ? top.spanId : null);
    const ctx = childContext(holder, parent);
    const span = new Span({
      ...fields,
      trace_id: ctx.trace.traceId!,
      span_id: holder.spanId,
      name,
      span_type: spanType,
      workflow_name: this.workflowName,
      parent_span_id: holder.parentSpanId,
    });

    const finish = (error?: unknown) => {
      span.finish(error);
      const data = span.toDict();
      for (const [k, v] of Object.entries(this.traceAttributes(ctx))) {
        if (!(k in data)) data[k] = v;
      }
      Object.assign(data, holder.attributes);
      if (data.parent_span_id === null || data.parent_span_id === undefined) delete data.parent_span_id;
      void safeExport(this.exporter, data);
    };

    let result: T;
    try {
      result = storage.run(ctx, () => fn(span));
    } catch (e) {
      finish(e);
      throw e;
    }
    if (isThenable(result)) {
      (result as PromiseLike<unknown>).then(() => finish(), (e) => finish(e ?? new Error("rejected")));
      return result;
    }
    finish();
    return result;
  }

  /**
   * Send a span directly. `span_id`, `parent_span_id`, `trace_id` and
   * `timestamp` can be passed to override the defaults. Inside a running span,
   * it becomes a child of that span.
   */
  sendSpan(data: { span_type: SpanType; name: string; duration_ms?: number } & Record<string, unknown>): Promise<boolean> {
    return this.sendInContext(currentContext(), data);
  }

  private sendInContext(ctx: TelemetryContext, input: Record<string, unknown>): Promise<boolean> {
    const kwargs: Record<string, unknown> = { ...input };
    const take = (k: string) => {
      const v = kwargs[k];
      delete kwargs[k];
      return v;
    };
    const spanType = take("span_type");
    const name = take("name");
    const durationMs = take("duration_ms");

    // undefined = "use the running span as parent"; null = "no parent" (endSpan of a root span).
    let parentId = take("parent_span_id") as string | null | undefined;
    if (parentId === undefined) {
      const top = ctx.stack.length ? ctx.stack[ctx.stack.length - 1] : undefined;
      if (top) parentId = top.spanId;
    }
    // A standalone call outside any trace is a trace of its own.
    const traceId = (take("trace_id") as string) || ctx.trace.traceId || newTraceId();

    const spanData: SpanData = {
      trace_id: traceId,
      span_id: (take("span_id") as string) || newSpanId(),
      parent_span_id: parentId,
      span_type: spanType,
      name,
      workflow_name: this.workflowName,
      timestamp: (take("timestamp") as string) || nowIso(),
      duration_ms: (durationMs as number) || 0,
      status: (take("status") as string) ?? "OK",
      is_error: (take("is_error") as number) ?? 0,
    };
    if (parentId === undefined || parentId === null) delete spanData.parent_span_id;

    Object.assign(spanData, this.traceAttributes(ctx));
    for (const [k, v] of Object.entries(kwargs)) {
      if (v !== undefined && v !== null && v !== "") spanData[k] = v;
    }
    return safeExport(this.exporter, spanData);
  }

  // ----------------------------------------------------------------- scores
  /**
   * Attach a score to a trace (or one span in it). Numeric, boolean and
   * categorical (string) values are supported.
   */
  score(name: string, value: number | boolean | string, opts: ScoreOptions = {}): Promise<boolean> {
    let dataType = opts.dataType;
    if (!dataType) {
      if (typeof value === "boolean") dataType = "BOOLEAN";
      else if (typeof value === "number") dataType = "NUMERIC";
      else dataType = "CATEGORICAL";
    }
    dataType = dataType.toUpperCase() as ScoreDataType;
    const ctx = currentContext();
    const traceId = opts.traceId ?? ctx.trace.traceId;
    if (!traceId) throw new Error("score() needs a traceId when no trace is active");

    const event: SpanData = {
      span_type: "SCORE",
      score_id: newTraceId(),
      trace_id: traceId,
      name,
      score_name: name,
      score_data_type: dataType,
      score_source: opts.source ?? "api",
      workflow_name: this.workflowName,
      timestamp: nowIso(),
    };
    if (dataType === "BOOLEAN") event.score_value = value ? 1 : 0;
    else if (dataType === "NUMERIC") event.score_value = Number(value);
    else event.score_string = String(value);
    if (opts.spanId) event.span_id = opts.spanId;
    if (opts.comment) event.comment = opts.comment;
    const attrs = this.traceAttributes(ctx);
    for (const key of ["session_id", "user_id", "environment", "release"]) {
      if (attrs[key] !== undefined && attrs[key] !== null) event[key] = attrs[key];
    }
    if (opts.metadata && Object.keys(opts.metadata).length) event.metadata = opts.metadata;
    return safeExport(this.exporter, event);
  }

  /** Send everything that is buffered and wait for in-flight requests. */
  flush(): Promise<void> {
    return this.exporter.flush();
  }

  /** Flush and stop the exporter (call before a short-lived process exits). */
  shutdown(): Promise<void> {
    return this.exporter.stop();
  }
}

export type ScoreDataType = "NUMERIC" | "BOOLEAN" | "CATEGORICAL";

export interface ScoreOptions {
  traceId?: string;
  spanId?: string;
  comment?: string;
  dataType?: ScoreDataType | Lowercase<ScoreDataType>;
  source?: string;
  metadata?: Record<string, unknown>;
}

// =============================================================================
// GLOBAL INSTANCE & SETUP
// =============================================================================

let telemetryInstance: GenAITelemetry | null = null;

export type ExporterType =
  | "splunk"
  | "elasticsearch" | "es" | "elastic"
  | "otlp" | "opentelemetry" | "otel"
  | "datadog"
  | "prometheus"
  | "loki"
  | "cloudwatch" | "aws"
  | "file"
  | "console";

/** One entry of a multi-exporter list (camelCase keys, same meaning as the Python dict keys). */
export interface ExporterConfig {
  type: ExporterType;
  url?: string;
  token?: string;
  index?: string;
  scoreIndex?: string;
  hosts?: string[];
  apiKey?: string;
  username?: string;
  password?: string;
  endpoint?: string;
  headers?: Record<string, string>;
  site?: string;
  gateway?: string;
  jobName?: string;
  tenantId?: string;
  logGroup?: string;
  region?: string;
  path?: string;
  colored?: boolean;
  verbose?: boolean;
  verifySsl?: boolean;
  batchSize?: number;
  flushInterval?: number;
  serviceName?: string;
}

export interface SetupTelemetryOptions {
  /** Name of your application/workflow. */
  workflowName: string;
  /**
   * Exporter type, exporter instance, or a list of exporter configs for
   * several backends at once. Default "console".
   */
  exporter?: ExporterType | BaseExporter | ExporterConfig[];
  serviceName?: string;
  // Splunk
  splunkUrl?: string;
  splunkToken?: string;
  splunkIndex?: string;
  /** Splunk index for score events (default "genai_evals"). */
  splunkScoreIndex?: string;
  // Elasticsearch
  esHosts?: string[];
  esIndex?: string;
  esApiKey?: string;
  esUsername?: string;
  esPassword?: string;
  // OpenTelemetry
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  // Datadog
  datadogApiKey?: string;
  datadogSite?: string;
  // Prometheus
  prometheusGateway?: string;
  // Loki
  lokiUrl?: string;
  lokiTenantId?: string;
  // CloudWatch
  cloudwatchLogGroup?: string;
  cloudwatchRegion?: string;
  // File
  filePath?: string;
  // Common
  /** Also print spans to the console. */
  console?: boolean;
  /** Verify TLS certificates (default false, same as the Python SDK). */
  verifySsl?: boolean;
  batchSize?: number;
  flushInterval?: number;
  // Trace / content
  /** Tag every span with this environment (e.g. "production"). */
  environment?: string;
  /** Tag every span with your app release / version. */
  release?: string;
  /**
   * Record inputs and outputs of traced functions as prompt_text /
   * response_text. Off by default because prompts can contain personal data.
   */
  captureContent?: boolean;
  /** Max characters kept for each input / output (default 10000). */
  maxContentLength?: number;
}

/**
 * Initialize GenAI telemetry with the specified exporter(s).
 *
 * @example
 * // Splunk
 * setupTelemetry({ workflowName: "my-app", exporter: "splunk",
 *   splunkUrl: "http://splunk:8088", splunkToken: "xxx" });
 *
 * // Elasticsearch
 * setupTelemetry({ workflowName: "my-app", exporter: "elasticsearch",
 *   esHosts: ["http://localhost:9200"] });
 *
 * // Multiple exporters
 * setupTelemetry({ workflowName: "my-app", exporter: [
 *   { type: "splunk", url: "...", token: "..." },
 *   { type: "elasticsearch", hosts: ["..."] },
 *   { type: "console" },
 * ]});
 */
export function setupTelemetry(options: SetupTelemetryOptions): GenAITelemetry {
  const exporter = options.exporter ?? "console";
  const exporters: BaseExporter[] = [];

  if (Array.isArray(exporter)) {
    for (const cfg of exporter) {
      exporters.push(createExporter(cfg.type ?? "console", cfg as unknown as Record<string, unknown>));
    }
  } else if (typeof exporter === "string") {
    exporters.push(
      createExporter(exporter, {
        splunkUrl: options.splunkUrl,
        splunkToken: options.splunkToken,
        splunkIndex: options.splunkIndex ?? "genai_traces",
        splunkScoreIndex: options.splunkScoreIndex ?? "genai_evals",
        esHosts: options.esHosts,
        esIndex: options.esIndex ?? "genai-traces",
        esApiKey: options.esApiKey,
        esUsername: options.esUsername,
        esPassword: options.esPassword,
        otlpEndpoint: options.otlpEndpoint,
        otlpHeaders: options.otlpHeaders,
        datadogApiKey: options.datadogApiKey,
        datadogSite: options.datadogSite ?? "datadoghq.com",
        prometheusGateway: options.prometheusGateway,
        lokiUrl: options.lokiUrl,
        lokiTenantId: options.lokiTenantId,
        cloudwatchLogGroup: options.cloudwatchLogGroup,
        cloudwatchRegion: options.cloudwatchRegion ?? "us-east-1",
        filePath: options.filePath,
        verifySsl: options.verifySsl ?? false,
        batchSize: options.batchSize ?? 1,
        flushInterval: options.flushInterval ?? 5.0,
        serviceName: options.serviceName ?? options.workflowName,
      }),
    );
  } else if (exporter instanceof BaseExporter) {
    exporters.push(exporter);
  }

  if (options.console && !exporters.some((e) => e instanceof ConsoleExporter)) {
    exporters.push(new ConsoleExporter());
  }
  if (options.filePath && !exporters.some((e) => e instanceof FileExporter)) {
    exporters.push(new FileExporter(options.filePath));
  }
  if (!exporters.length) exporters.push(new ConsoleExporter());

  const finalExporter = exporters.length > 1 ? new MultiExporter(exporters) : exporters[0]!;

  // Replacing an earlier setup: stop its exporter so its timers don't linger.
  if (telemetryInstance && telemetryInstance.exporter !== finalExporter) {
    void telemetryInstance.exporter.stop();
  }

  finalExporter.start();
  telemetryInstance = new GenAITelemetry({
    workflowName: options.workflowName,
    exporter: finalExporter,
    serviceName: options.serviceName,
    environment: options.environment,
    release: options.release,
    captureContent: options.captureContent,
    maxContentLength: options.maxContentLength,
  });
  return telemetryInstance;
}

/** Create an exporter instance from a type and a config object. */
export function createExporter(exporterType: string, config: Record<string, unknown>): BaseExporter {
  const c = config as Record<string, any>;
  const type = exporterType.toLowerCase();

  switch (type) {
    case "splunk": {
      const url = c.splunkUrl ?? c.url;
      const token = c.splunkToken ?? c.token;
      if (!url || !token) throw new Error("Splunk requires splunkUrl and splunkToken");
      return new SplunkHECExporter({
        hecUrl: url,
        hecToken: token,
        index: c.splunkIndex ?? c.index ?? "genai_traces",
        scoreIndex: c.splunkScoreIndex ?? c.scoreIndex ?? "genai_evals",
        verifySsl: c.verifySsl ?? false,
        batchSize: c.batchSize ?? 1,
        flushInterval: c.flushInterval ?? 5.0,
      });
    }
    case "elasticsearch":
    case "es":
    case "elastic":
      return new ElasticsearchExporter({
        hosts: c.esHosts ?? c.hosts ?? ["http://localhost:9200"],
        index: c.esIndex ?? c.index ?? "genai-traces",
        apiKey: c.esApiKey ?? c.apiKey,
        username: c.esUsername ?? c.username,
        password: c.esPassword ?? c.password,
        verifySsl: c.verifySsl ?? true,
        batchSize: c.batchSize ?? 1,
        flushInterval: c.flushInterval ?? 5.0,
      });
    case "otlp":
    case "opentelemetry":
    case "otel":
      return new OTLPExporter({
        endpoint: c.otlpEndpoint ?? c.endpoint ?? "http://localhost:4318",
        headers: c.otlpHeaders ?? c.headers,
        serviceName: c.serviceName ?? "genai-app",
        verifySsl: c.verifySsl ?? true,
        batchSize: c.batchSize ?? 10,
        flushInterval: c.flushInterval ?? 5.0,
      });
    case "datadog": {
      const apiKey = c.datadogApiKey ?? c.apiKey;
      if (!apiKey) throw new Error("Datadog requires datadogApiKey");
      return new DatadogExporter({
        apiKey,
        site: c.datadogSite ?? c.site ?? "datadoghq.com",
        serviceName: c.serviceName ?? "genai-app",
        batchSize: c.batchSize ?? 10,
        flushInterval: c.flushInterval ?? 5.0,
      });
    }
    case "prometheus":
      return new PrometheusExporter({
        pushgatewayUrl: c.prometheusGateway ?? c.gateway ?? "http://localhost:9091",
        jobName: c.jobName ?? "genai_telemetry",
      });
    case "loki":
      return new LokiExporter({
        url: c.lokiUrl ?? c.url ?? "http://localhost:3100",
        tenantId: c.lokiTenantId ?? c.tenantId,
        batchSize: c.batchSize ?? 10,
        flushInterval: c.flushInterval ?? 5.0,
      });
    case "cloudwatch":
    case "aws":
      return new CloudWatchExporter({
        logGroup: c.cloudwatchLogGroup ?? c.logGroup ?? "/genai/traces",
        region: c.cloudwatchRegion ?? c.region ?? "us-east-1",
        batchSize: c.batchSize ?? 10,
        flushInterval: c.flushInterval ?? 5.0,
      });
    case "file":
      return new FileExporter({ filePath: c.filePath ?? c.path ?? "genai_traces.jsonl" });
    case "console":
      return new ConsoleExporter({ colored: c.colored ?? true, verbose: c.verbose ?? false });
    default:
      throw new Error(`Unknown exporter type: ${exporterType}`);
  }
}

/** Get the telemetry instance. Throws if setupTelemetry() hasn't been called. */
export function getTelemetry(): GenAITelemetry {
  if (!telemetryInstance) throw new Error("Call setupTelemetry() first");
  return telemetryInstance;
}

/** The telemetry instance, or null when not set up (never throws). */
export function getTelemetryOrNull(): GenAITelemetry | null {
  return telemetryInstance;
}

/** Flush and stop the global telemetry exporter. Call before a short-lived script exits. */
export async function shutdownTelemetry(): Promise<void> {
  if (telemetryInstance) await telemetryInstance.shutdown();
}

/** Send everything buffered by the global telemetry exporter. */
export async function flushTelemetry(): Promise<void> {
  if (telemetryInstance) await telemetryInstance.flush();
}

// =============================================================================
// TRACE CONTEXT, SCORES, HELPERS
// =============================================================================

/**
 * Group everything traced inside `fn` into one trace and tag it.
 *
 * @example
 * const answer = await traceContext({ session_id: chatId, user_id: user.id, tags: ["beta"] },
 *   () => ragAnswer(question));
 */
export function traceContext<T>(attributes: TraceAttributes, fn: (traceId: string) => T): T {
  const telemetry = getTelemetry();
  const parent = currentContext();
  const ctx: TelemetryContext = {
    trace: {
      traceId: parent.trace.traceId ?? newTraceId(),
      attrs: parent.trace.attrs ? { ...parent.trace.attrs } : null,
      inContext: true,
    },
    stack: parent.stack,
  };
  return storage.run(ctx, () => {
    telemetry.updateTrace(attributes);
    return fn(ctx.trace.traceId!);
  });
}

/** Set session_id, user_id, tags, metadata, trace_name, ... on the current trace. */
export function updateCurrentTrace(attributes: TraceAttributes): void {
  getTelemetry().updateTrace(attributes);
}

/**
 * Add attributes (e.g. prompt_name, prompt_version, metadata) to the span
 * that is currently running.
 */
export function updateCurrentSpan(attributes: Record<string, unknown>): void {
  getTelemetry().currentSpan()?.update(attributes);
}

/** Trace id of the running trace, e.g. to attach user feedback later. */
export function getCurrentTraceId(): string | null {
  return currentContext().trace.traceId ?? null;
}

export function getCurrentSpanId(): string | null {
  return ctxCurrentSpan()?.spanId ?? null;
}

/**
 * Send a score (user feedback, an eval result, ...) for a trace.
 *
 * @example
 * await score("user_feedback", 1, { traceId: tid, comment: "Helpful answer" });
 * await score("correctness", 0.8);          // current trace
 * await score("tone", "friendly");          // categorical
 */
export function score(name: string, value: number | boolean | string, opts: ScoreOptions = {}): Promise<boolean> {
  return getTelemetry().score(name, value, opts);
}
