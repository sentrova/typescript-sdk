/**
 * Minimal HTTP client built on node:http / node:https (no dependencies).
 *
 * Node's built-in fetch cannot turn off certificate checks per request, and
 * several exporters (like the Python SDK) offer `verifySsl: false` for
 * self-signed Splunk / Elasticsearch certificates, so this goes through the
 * http(s) modules directly.
 */
import * as http from "node:http";
import * as https from "node:https";

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Verify TLS certificates (default true). */
  verifySsl?: boolean;
  /** Timeout in milliseconds (default 10000). */
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  body: string;
}

export function httpRequest(url: string, opts: HttpRequestOptions = {}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const isHttps = parsed.protocol === "https:";
    const lib = isHttps ? https : http;
    const body = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
    const headers: Record<string, string | number> = { ...(opts.headers ?? {}) };
    if (body) headers["Content-Length"] = body.length;

    const req = lib.request(
      parsed,
      {
        method: opts.method ?? (body ? "POST" : "GET"),
        headers,
        ...(isHttps ? { rejectUnauthorized: opts.verifySsl !== false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(opts.timeoutMs ?? 10_000, () => {
      req.destroy(new Error(`Request to ${parsed.host} timed out`));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export function basicAuth(username: string, password: string): string {
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}
