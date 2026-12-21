/**
 * Base exporter interface for all telemetry exporters.
 */
import { logger } from "../logger.js";

export type SpanData = Record<string, unknown>;

/**
 * Abstract base class for all exporters.
 *
 * Unlike the Python SDK, export() is asynchronous because network I/O in Node
 * is asynchronous. It never rejects: failures are logged and reported as `false`.
 */
export abstract class BaseExporter {
  /** Export a single span. Resolves to true if the export was successful. */
  abstract export(spanData: SpanData): Promise<boolean>;

  /** Export multiple spans. Override for batch optimization. */
  async exportBatch(spans: SpanData[]): Promise<boolean> {
    const results = await Promise.all(spans.map((s) => this.export(s)));
    return results.every(Boolean);
  }

  /** Start the exporter. */
  start(): void {}

  /** Stop the exporter and flush pending data. */
  async stop(): Promise<void> {
    await this.flush();
  }

  /** Flush any buffered data and wait for in-flight requests. */
  async flush(): Promise<void> {}

  /** Check if the exporter is healthy. */
  async healthCheck(): Promise<boolean> {
    return true;
  }
}

export interface BatchingOptions {
  /** Number of events to batch before sending (1 = send each span right away). */
  batchSize?: number;
  /** Seconds between automatic flushes when batching. */
  flushInterval?: number;
}

/**
 * Shared batching logic used by the HTTP exporters (Splunk, Elasticsearch,
 * OTLP, Datadog, Loki, CloudWatch). Subclasses implement sendBatch().
 *
 * - batchSize <= 1: each span is sent right away.
 * - batchSize > 1: spans are buffered and sent when the batch is full, every
 *   `flushInterval` seconds, on flush()/stop(), and before the process exits.
 */
export abstract class BatchingExporter extends BaseExporter {
  readonly batchSize: number;
  readonly flushInterval: number;
  protected batch: SpanData[] = [];
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = new Set<Promise<boolean>>();
  private readonly onBeforeExit = () => {
    if (this.batch.length) void this.flush();
  };

  constructor(opts: BatchingOptions = {}) {
    super();
    this.batchSize = opts.batchSize ?? 1;
    this.flushInterval = opts.flushInterval ?? 5.0;
  }

  /** Send a batch of spans to the backend. Must not throw. */
  protected abstract sendBatch(batch: SpanData[]): Promise<boolean>;

  override start(): void {
    if (this.running) return;
    this.running = true;
    if (this.batchSize > 1) {
      this.timer = setInterval(() => void this.flush(), this.flushInterval * 1000);
      this.timer.unref();
    }
    process.on("beforeExit", this.onBeforeExit);
  }

  override async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    process.off("beforeExit", this.onBeforeExit);
    await this.flush();
  }

  override async flush(): Promise<void> {
    if (this.batch.length) {
      const batch = this.batch;
      this.batch = [];
      this.track(batch);
    }
    await Promise.all([...this.inFlight]);
  }

  override async export(spanData: SpanData): Promise<boolean> {
    if (this.batchSize <= 1) return this.track([spanData]);
    this.batch.push(spanData);
    if (this.batch.length >= this.batchSize) void this.flush();
    return true;
  }

  override async exportBatch(spans: SpanData[]): Promise<boolean> {
    return this.track(spans);
  }

  private track(batch: SpanData[]): Promise<boolean> {
    const p = this.sendBatch(batch).catch((e) => {
      logger.error(`${this.constructor.name} error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    });
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
    return p;
  }
}
