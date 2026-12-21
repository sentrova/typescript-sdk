/**
 * Trace context that follows async work.
 *
 * The Python SDK keeps the trace id, the span stack and the trace attributes in
 * `contextvars`. Node's equivalent is `AsyncLocalStorage`: every span runs its
 * function inside `storage.run(...)`, so anything traced inside it (another
 * wrapper, or an auto-instrumented LLM call) sees it as the parent, across
 * `await`s, timers and callbacks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { newSpanId, newTraceId } from "./ids.js";

/** Trace-level state. Shared (by reference) by every span in one trace. */
export interface TraceState {
  traceId: string | null;
  attrs: Record<string, unknown> | null;
  /** True inside traceContext(): the trace stays open across several top-level calls. */
  inContext: boolean;
}

/** A span that is in progress and sits on the span stack. */
export class ActiveSpan {
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly spanType: string;
  readonly startTime: Date;
  readonly attributes: Record<string, unknown> = {};

  constructor(name: string, spanType: string, parentSpanId: string | null, spanId?: string) {
    this.spanId = spanId ?? newSpanId();
    this.parentSpanId = parentSpanId;
    this.name = name;
    this.spanType = spanType;
    this.startTime = new Date();
  }

  /** Add attributes (e.g. prompt_name, metadata) to this span. `undefined`/`null` values are skipped. */
  update(attributes: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined && v !== null) this.attributes[k] = v;
    }
  }
}

export interface TelemetryContext {
  trace: TraceState;
  stack: readonly ActiveSpan[];
}

export const storage = new AsyncLocalStorage<TelemetryContext>();

function freshContext(): TelemetryContext {
  return { trace: { traceId: null, attrs: null, inContext: false }, stack: [] };
}

/** Current context, or a read-only empty one when nothing is running. */
export function currentContext(): TelemetryContext {
  return storage.getStore() ?? freshContext();
}

/**
 * Current context, creating one for this async flow if needed so that it can be
 * changed (the equivalent of calling `ContextVar.set()` at the top level).
 */
export function mutableContext(): TelemetryContext {
  let ctx = storage.getStore();
  if (!ctx) {
    ctx = freshContext();
    storage.enterWith(ctx);
  }
  return ctx;
}

export function currentSpan(): ActiveSpan | undefined {
  const { stack } = currentContext();
  return stack.length ? stack[stack.length - 1] : undefined;
}

/**
 * Build the context a new span runs in.
 *
 * - Inside another span, or inside traceContext(): the span joins that trace.
 * - Otherwise (outermost span): a new trace starts. If newTrace()/updateTrace()
 *   prepared an id or attributes for the next trace, they are used once and then
 *   cleared, like `_close_trace_if_done()` in the Python SDK.
 */
export function childContext(span: ActiveSpan, parent: TelemetryContext): TelemetryContext {
  if (parent.stack.length || parent.trace.inContext) {
    if (!parent.trace.traceId) parent.trace.traceId = newTraceId();
    return { trace: parent.trace, stack: [...parent.stack, span] };
  }
  const trace: TraceState = {
    traceId: parent.trace.traceId ?? newTraceId(),
    attrs: parent.trace.attrs ? { ...parent.trace.attrs } : null,
    inContext: false,
  };
  // The pending id/attributes belong to this trace now.
  parent.trace.traceId = null;
  parent.trace.attrs = null;
  return { trace, stack: [span] };
}

