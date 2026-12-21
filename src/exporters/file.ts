/**
 * File exporter for writing spans to JSONL files.
 */
import * as fs from "node:fs";
import { logger } from "../logger.js";
import { BaseExporter, type SpanData } from "./base.js";

export interface FileExporterOptions {
  /** Path to the output file. */
  filePath: string;
  /** Rotate the file when it exceeds this size in MB (default 100). */
  rotateSizeMb?: number;
}

function stamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Writes spans to a JSONL file. Writes are synchronous (appendFileSync), so
 * lines are never interleaved and nothing is lost if the process exits right
 * after a span ends.
 */
export class FileExporter extends BaseExporter {
  readonly filePath: string;
  readonly rotateSizeMb: number;

  constructor(opts: FileExporterOptions | string) {
    super();
    const o = typeof opts === "string" ? { filePath: opts } : opts;
    this.filePath = o.filePath;
    this.rotateSizeMb = o.rotateSizeMb ?? 100;
  }

  override async export(spanData: SpanData): Promise<boolean> {
    try {
      // Check for rotation
      if (fs.existsSync(this.filePath)) {
        const sizeMb = fs.statSync(this.filePath).size / (1024 * 1024);
        if (sizeMb >= this.rotateSizeMb) {
          fs.renameSync(this.filePath, `${this.filePath}.${stamp()}`);
        }
      }
      fs.appendFileSync(this.filePath, JSON.stringify(spanData) + "\n", "utf8");
      return true;
    } catch (e) {
      logger.error(`File write error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
