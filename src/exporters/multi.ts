/**
 * Multi-exporter for sending spans to multiple backends simultaneously.
 */
import { logger } from "../logger.js";
import { BaseExporter, type SpanData } from "./base.js";

/** Sends spans to multiple exporters simultaneously. */
export class MultiExporter extends BaseExporter {
  readonly exporters: BaseExporter[];

  constructor(exporters: BaseExporter[]) {
    super();
    this.exporters = exporters;
  }

  /**
   * Export the span to all configured exporters. Resolves to true if at least
   * one exporter succeeds. Each exporter gets its own copy of the span, so an
   * exporter that adds fields (Elasticsearch adds @timestamp) doesn't change
   * what the others send.
   */
  override async export(spanData: SpanData): Promise<boolean> {
    const results = await Promise.all(
      this.exporters.map(async (exp) => {
        try {
          return await exp.export({ ...spanData });
        } catch (e) {
          logger.error(`Exporter error: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        }
      }),
    );
    return results.some(Boolean);
  }

  override start(): void {
    for (const exp of this.exporters) exp.start();
  }

  override async stop(): Promise<void> {
    await Promise.all(this.exporters.map((e) => e.stop()));
  }

  override async flush(): Promise<void> {
    await Promise.all(this.exporters.map((e) => e.flush()));
  }

  /** True if any exporter is healthy. */
  override async healthCheck(): Promise<boolean> {
    const results = await Promise.all(this.exporters.map((e) => e.healthCheck().catch(() => false)));
    return results.some(Boolean);
  }
}
