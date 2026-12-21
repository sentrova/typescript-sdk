/**
 * Console exporter for debugging and development.
 */
import { BaseExporter, type SpanData } from "./base.js";

export interface ConsoleExporterOptions {
  /** Use ANSI colors (default true). */
  colored?: boolean;
  /** Also print the full span as JSON (default false). */
  verbose?: boolean;
  /** Where to write lines (default console.log). */
  write?: (line: string) => void;
}

const COLORS: Record<string, string> = {
  LLM: "\x1b[94m", // Blue
  EMBEDDING: "\x1b[95m", // Magenta
  RETRIEVER: "\x1b[96m", // Cyan
  TOOL: "\x1b[93m", // Yellow
  CHAIN: "\x1b[92m", // Green
  AGENT: "\x1b[91m", // Red
  ERROR: "\x1b[91m", // Red
};
const RESET = "\x1b[0m";

/** Prints spans to the console. */
export class ConsoleExporter extends BaseExporter {
  readonly colored: boolean;
  readonly verbose: boolean;
  private readonly write: (line: string) => void;

  constructor(opts: ConsoleExporterOptions = {}) {
    super();
    this.colored = opts.colored ?? true;
    this.verbose = opts.verbose ?? false;
    this.write = opts.write ?? ((line) => console.log(line));
  }

  /** Format one span as a single line. */
  format(spanData: SpanData): string {
    const spanType = String(spanData.span_type ?? "UNKNOWN");
    const name = String(spanData.name ?? "unknown");
    const duration = Number(spanData.duration_ms ?? 0);
    const status = String(spanData.status ?? "OK");
    const model = String(spanData.model_name ?? "");
    const inTok = Number(spanData.input_tokens ?? 0) || 0;
    const outTok = Number(spanData.output_tokens ?? 0) || 0;
    const total = inTok + outTok;

    const typeCol = `[${spanType.padEnd(12)}]`;
    const durCol = `${duration.toFixed(1).padStart(8)}ms`;
    const statusCol = status.padEnd(5);
    const tail = `${model} | in:${inTok} out:${outTok} total:${total}`;

    if (this.colored) {
      const color = COLORS[spanType] ?? RESET;
      const statusColor = status === "ERROR" ? "\x1b[91m" : "\x1b[92m";
      return `${color}${typeCol}${RESET} ${name.padEnd(30)} | ${durCol} | ${statusColor}${statusCol}${RESET} | ${tail}`;
    }
    return `${typeCol} ${name.padEnd(30)} | ${durCol} | ${statusCol} | ${tail}`;
  }

  override async export(spanData: SpanData): Promise<boolean> {
    this.write(this.format(spanData));
    if (this.verbose) {
      const json = JSON.stringify(spanData, null, 2).replace(/\n/g, "\n    ");
      this.write(`    ${json}`);
    }
    return true;
  }
}
