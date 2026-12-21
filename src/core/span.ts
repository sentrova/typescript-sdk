/**
 * Span class representing a single span in a trace.
 */
import { errorMessage, errorName, roundMs } from "./ids.js";

export type SpanType =
  | "LLM"
  | "EMBEDDING"
  | "RETRIEVER"
  | "TOOL"
  | "CHAIN"
  | "AGENT"
  | "SCORE"
  | (string & {});

export interface SpanFields {
  model_name?: string;
  model_provider?: string;
  input_tokens?: number;
  output_tokens?: number;
  temperature?: number;
  max_tokens?: number;
  embedding_model?: string;
  embedding_dimensions?: number;
  vector_store?: string;
  documents_retrieved?: number;
  relevance_score?: number;
  tool_name?: string;
  agent_name?: string;
  agent_type?: string;
}

export interface SpanInit extends SpanFields {
  trace_id: string;
  span_id: string;
  name: string;
  span_type: SpanType;
  workflow_name?: string;
  parent_span_id?: string | null;
}

const OPTIONAL_FIELDS = [
  "workflow_name", "parent_span_id", "error_message", "error_type",
  "model_name", "model_provider", "input_tokens", "output_tokens",
  "temperature", "max_tokens", "embedding_model", "embedding_dimensions",
  "vector_store", "documents_retrieved", "relevance_score",
  "tool_name", "agent_name", "agent_type",
] as const;

/** Represents a single span in a trace. */
export class Span {
  trace_id: string;
  span_id: string;
  name: string;
  span_type: SpanType;
  workflow_name?: string;
  parent_span_id?: string | null;
  start_time: number;
  end_time: number | null = null;
  duration_ms: number | null = null;
  status: "OK" | "ERROR" = "OK";
  is_error: 0 | 1 = 0;
  error_message: string | null = null;
  error_type: string | null = null;

  // LLM fields
  model_name?: string;
  model_provider?: string;
  input_tokens: number;
  output_tokens: number;
  temperature?: number;
  max_tokens?: number;

  // Embedding fields
  embedding_model?: string;
  embedding_dimensions?: number;

  // Retrieval fields
  vector_store?: string;
  documents_retrieved: number;
  relevance_score?: number;

  // Tool fields
  tool_name?: string;

  // Agent fields
  agent_name?: string;
  agent_type?: string;

  /** Custom attributes. */
  attributes: Record<string, unknown> = {};

  constructor(init: SpanInit) {
    this.trace_id = init.trace_id;
    this.span_id = init.span_id;
    this.name = init.name;
    this.span_type = init.span_type;
    this.workflow_name = init.workflow_name;
    this.parent_span_id = init.parent_span_id;
    this.start_time = Date.now();

    this.model_name = init.model_name;
    this.model_provider = init.model_provider;
    this.input_tokens = init.input_tokens ?? 0;
    this.output_tokens = init.output_tokens ?? 0;
    this.temperature = init.temperature;
    this.max_tokens = init.max_tokens;
    this.embedding_model = init.embedding_model;
    this.embedding_dimensions = init.embedding_dimensions;
    this.vector_store = init.vector_store;
    this.documents_retrieved = init.documents_retrieved ?? 0;
    this.relevance_score = init.relevance_score;
    this.tool_name = init.tool_name;
    this.agent_name = init.agent_name;
    this.agent_type = init.agent_type;
  }

  /** Set a custom attribute. */
  setAttribute(key: string, value: unknown): void {
    this.attributes[key] = value;
  }

  /** Set error information. */
  setError(error: unknown): void {
    this.status = "ERROR";
    this.is_error = 1;
    this.error_message = errorMessage(error);
    this.error_type = errorName(error);
  }

  /** Complete the span. */
  finish(error?: unknown): void {
    this.end_time = Date.now();
    this.duration_ms = roundMs(this.end_time - this.start_time);
    if (error !== undefined) this.setError(error);
  }

  /** Convert span to a plain object (the event that gets exported). */
  toDict(): Record<string, unknown> {
    const data: Record<string, unknown> = {
      trace_id: this.trace_id,
      span_id: this.span_id,
      name: this.name,
      span_type: this.span_type,
      timestamp: new Date(this.start_time).toISOString(),
      duration_ms: this.duration_ms || 0,
      status: this.status,
      is_error: this.is_error,
    };

    const self = this as unknown as Record<string, unknown>;
    for (const field of OPTIONAL_FIELDS) {
      const value = self[field];
      if (value !== undefined && value !== null && value !== "" && value !== 0) {
        data[field] = value;
      }
    }

    if (this.span_type === "LLM") {
      data.input_tokens = this.input_tokens || 0;
      data.output_tokens = this.output_tokens || 0;
    }

    Object.assign(data, this.attributes);
    return data;
  }
}
