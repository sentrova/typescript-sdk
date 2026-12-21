/**
 * AWS CloudWatch Logs exporter.
 *
 * Uses the AWS SDK v3 (`@aws-sdk/client-cloudwatch-logs`), which is an optional
 * peer dependency, the same way the Python SDK uses boto3 only if installed:
 *
 *   npm install @aws-sdk/client-cloudwatch-logs
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { logger } from "../logger.js";
import { BatchingExporter, type BatchingOptions, type SpanData } from "./base.js";

export interface CloudWatchExporterOptions extends BatchingOptions {
  /** Log group name (default "/genai/traces"). */
  logGroup?: string;
  /** Log stream name (default genai-YYYY-MM-DD). */
  logStream?: string;
  /** AWS region (default "us-east-1"). */
  region?: string;
  /** Access key id (defaults to the normal AWS credential chain). */
  accessKeyId?: string;
  /** Secret access key (defaults to the normal AWS credential chain). */
  secretAccessKey?: string;
  /** Pass your own CloudWatchLogsClient (useful for custom credentials or tests). */
  client?: unknown;
}

type CwModule = {
  CloudWatchLogsClient: new (cfg: Record<string, unknown>) => { send(cmd: unknown): Promise<any> };
  PutLogEventsCommand: new (input: Record<string, unknown>) => unknown;
  CreateLogGroupCommand: new (input: Record<string, unknown>) => unknown;
  CreateLogStreamCommand: new (input: Record<string, unknown>) => unknown;
};

function loadAwsSdk(): CwModule | null {
  const id = "@aws-sdk/client-cloudwatch-logs";
  for (const base of [join(process.cwd(), "noop.js"), __filenameSafe()]) {
    try {
      return createRequire(base)(id) as CwModule;
    } catch {
      // try next
    }
  }
  return null;
}

function __filenameSafe(): string {
  // Works in both the CJS and ESM builds.
  return typeof __filename === "string" ? __filename : join(process.cwd(), "noop.js");
}

function localDate(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Sends spans to AWS CloudWatch Logs. */
export class CloudWatchExporter extends BatchingExporter {
  readonly logGroup: string;
  readonly logStream: string;
  readonly region: string;
  private readonly accessKeyId?: string;
  private readonly secretAccessKey?: string;
  private client: { send(cmd: unknown): Promise<any> } | null;
  private sdk: CwModule | null = null;
  private sequenceToken: string | undefined;

  constructor(opts: CloudWatchExporterOptions = {}) {
    super({ batchSize: opts.batchSize ?? 10, flushInterval: opts.flushInterval });
    this.logGroup = opts.logGroup ?? "/genai/traces";
    this.logStream = opts.logStream ?? `genai-${localDate()}`;
    this.region = opts.region ?? "us-east-1";
    this.accessKeyId = opts.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID;
    this.secretAccessKey = opts.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY;
    this.client = (opts.client as { send(cmd: unknown): Promise<any> }) ?? null;
  }

  private getClient(): { send(cmd: unknown): Promise<any> } | null {
    if (!this.sdk) this.sdk = loadAwsSdk();
    if (!this.sdk) {
      logger.warn("@aws-sdk/client-cloudwatch-logs not installed. Install with: npm install @aws-sdk/client-cloudwatch-logs");
      return null;
    }
    if (!this.client) {
      const cfg: Record<string, unknown> = { region: this.region };
      if (this.accessKeyId && this.secretAccessKey) {
        cfg.credentials = { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey };
      }
      this.client = new this.sdk.CloudWatchLogsClient(cfg);
    }
    return this.client;
  }

  protected async sendBatch(batch: SpanData[]): Promise<boolean> {
    if (!batch.length) return true;
    const client = this.getClient();
    if (!client || !this.sdk) return false;
    const { PutLogEventsCommand, CreateLogGroupCommand, CreateLogStreamCommand } = this.sdk;

    const now = Date.now();
    const input: Record<string, unknown> = {
      logGroupName: this.logGroup,
      logStreamName: this.logStream,
      logEvents: batch.map((span) => ({ timestamp: now, message: JSON.stringify(span) })),
    };
    if (this.sequenceToken) input.sequenceToken = this.sequenceToken;

    try {
      try {
        const res = await client.send(new PutLogEventsCommand(input));
        this.sequenceToken = res?.nextSequenceToken;
        return true;
      } catch (e: any) {
        if (e?.name !== "ResourceNotFoundException") throw e;
        // Create log group and stream, then retry once
        await client.send(new CreateLogGroupCommand({ logGroupName: this.logGroup })).catch(() => undefined);
        await client
          .send(new CreateLogStreamCommand({ logGroupName: this.logGroup, logStreamName: this.logStream }))
          .catch(() => undefined);
        const res = await client.send(new PutLogEventsCommand(input));
        this.sequenceToken = res?.nextSequenceToken;
        return true;
      }
    } catch (e) {
      logger.error(`CloudWatch Error: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
}
