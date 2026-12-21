import * as http from "node:http";
import { BaseExporter, type SpanData } from "../src/index.js";

/** Keeps exported spans in memory. */
export class MemoryExporter extends BaseExporter {
  spans: SpanData[] = [];
  async export(span: SpanData): Promise<boolean> {
    this.spans.push(span);
    return true;
  }
  byName(name: string): SpanData {
    const s = this.spans.find((x) => x.name === name);
    if (!s) throw new Error(`no span named ${name}; have ${this.spans.map((x) => x.name).join(", ")}`);
    return s;
  }
}

export interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Local HTTP server that records requests and answers with `status`. */
export async function startServer(
  respond: (req: Captured) => { status?: number; body?: string } = () => ({}),
): Promise<{ url: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const cap: Captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(cap);
      const r = respond(cap);
      res.writeHead(r.status ?? 200, { "Content-Type": "application/json" });
      res.end(r.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
