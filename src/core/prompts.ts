/**
 * Prompt management client: fetch versioned prompts from the GenAI
 * Observability Splunk app (KV store collection `lf_prompts`).
 *
 * Prompts are created and labelled in the app's Prompts page. At runtime:
 *
 * @example
 * setupPrompts({ splunkUrl: "https://splunk:8089", token: "<splunk auth token>" });
 * const prompt = await getPrompt("support-answer", { label: "production" });
 * const text = prompt.compile({ question: "How do I reset my password?" });
 *
 * Prompts are cached (default 60 s). If Splunk can't be reached, the last good
 * copy is served; on a cold start you can pass `fallback` so your app still works.
 */
import { httpRequest } from "../http.js";
import { logger } from "../logger.js";

const VAR = /\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g;

export interface ChatMessage {
  role: string;
  content: string;
  [key: string]: unknown;
}

export type PromptBody = string | ChatMessage[];

/** One version of a prompt. */
export class Prompt {
  constructor(
    public name: string,
    public version: number | null,
    public prompt: PromptBody,
    public type: "text" | "chat" = "text",
    public config: Record<string, unknown> = {},
    public labels: string[] = [],
    public isFallback = false,
  ) {}

  /** Variable names used in the prompt ({{name}}), in order of first use. */
  get variables(): string[] {
    const texts =
      this.type === "chat" && Array.isArray(this.prompt)
        ? this.prompt.map((m) => m.content ?? "")
        : [this.prompt as string];
    const out: string[] = [];
    for (const t of texts) {
      for (const m of (t ?? "").matchAll(VAR)) {
        if (!out.includes(m[1]!)) out.push(m[1]!);
      }
    }
    return out;
  }

  /** Fill in {{variables}}. Unknown variables are left as-is. */
  compile(variables: Record<string, unknown> = {}): PromptBody {
    const fill = (text: string) =>
      (text ?? "").replace(VAR, (whole, key: string) => (key in variables ? String(variables[key]) : whole));
    if (this.type === "chat" && Array.isArray(this.prompt)) {
      return this.prompt.map((m) => ({ ...m, content: fill(m.content ?? "") }));
    }
    return fill(this.prompt as string);
  }

  toString(): string {
    return `Prompt(name=${JSON.stringify(this.name)}, version=${this.version}, labels=${JSON.stringify(this.labels)})`;
  }
}

export interface PromptClientOptions {
  /** Splunk management URL, e.g. https://splunk:8089. */
  splunkUrl: string;
  /** Splunk auth token (Bearer). */
  token: string;
  /** Splunk app that holds the KV store collection (default "splunk_genai_observability"). */
  app?: string;
  /** Verify TLS certificates (default true). */
  verifySsl?: boolean;
  /** Seconds a fetched prompt is cached (default 60). */
  cacheTtl?: number;
  /** Request timeout in seconds (default 5). */
  timeout?: number;
}

export interface GetPromptOptions {
  /** Label to fetch (default "production"). "latest" returns the newest version. */
  label?: string | null;
  /** Exact version to fetch (takes priority over label). */
  version?: number | null;
  /** Used when Splunk can't be reached and nothing is cached. */
  fallback?: PromptBody;
}

type KvRecord = Record<string, unknown>;

function parseLabels(raw: unknown): string[] {
  const value = raw ?? "[]";
  if (Array.isArray(value)) return value.map(String);
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return String(value)
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }
}

function versionOf(r: KvRecord): number {
  const v = Number.parseFloat(String(r.version ?? 0));
  return Number.isNaN(v) ? 0 : v;
}

/** Reads prompts from the Splunk KV store over the REST API (port 8089). */
export class PromptClient {
  readonly base: string;
  private readonly token: string;
  readonly app: string;
  readonly verifySsl: boolean;
  readonly cacheTtl: number;
  readonly timeout: number;
  private cache = new Map<string, { at: number; prompt: Prompt }>();

  constructor(opts: PromptClientOptions) {
    this.base = opts.splunkUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.app = opts.app ?? "splunk_genai_observability";
    this.verifySsl = opts.verifySsl ?? true;
    this.cacheTtl = opts.cacheTtl ?? 60;
    this.timeout = opts.timeout ?? 5;
  }

  /** Fetch every stored version of a prompt. */
  async fetchVersions(name: string): Promise<KvRecord[]> {
    const query = new URLSearchParams({ query: JSON.stringify({ name }), output_mode: "json" });
    const url = `${this.base}/servicesNS/nobody/${encodeURIComponent(this.app)}/storage/collections/data/lf_prompts?${query}`;
    const res = await httpRequest(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.token}` },
      verifySsl: this.verifySsl,
      timeoutMs: this.timeout * 1000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Splunk KV store returned HTTP ${res.status}`);
    }
    return JSON.parse(res.body) as KvRecord[];
  }

  static toPrompt(rec: KvRecord): Prompt {
    const labels = parseLabels(rec.labels);
    let config: unknown = rec.config ?? {};
    if (typeof config === "string") {
      try {
        config = config.trim() ? JSON.parse(config) : {};
      } catch {
        config = {};
      }
    }
    let type = (rec.type as string) || "text";
    let body: unknown = rec.prompt ?? "";
    if (type === "chat" && typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        type = "text";
      }
    }
    const v = rec.version;
    const version = v === undefined || v === null || v === "" ? null : Math.trunc(Number.parseFloat(String(v)));
    return new Prompt(
      String(rec.name ?? ""),
      version,
      body as PromptBody,
      type === "chat" ? "chat" : "text",
      (config ?? {}) as Record<string, unknown>,
      labels,
    );
  }

  static choose(records: KvRecord[], label: string | null | undefined, version: number | null | undefined): KvRecord | undefined {
    const sorted = [...records].sort((a, b) => versionOf(b) - versionOf(a));
    if (version !== undefined && version !== null) {
      return sorted.find((r) => Math.trunc(versionOf(r)) === Math.trunc(version));
    }
    if (label === undefined || label === null || label === "latest") return sorted[0];
    return sorted.find((r) => parseLabels(r.labels).includes(label));
  }

  async get(name: string, opts: GetPromptOptions = {}): Promise<Prompt> {
    const label = opts.label === undefined ? "production" : opts.label;
    const version = opts.version ?? null;
    const key = JSON.stringify([name, label, version]);
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && now - cached.at < this.cacheTtl * 1000) return cached.prompt;

    try {
      const rec = PromptClient.choose(await this.fetchVersions(name), label, version);
      if (!rec) {
        throw new Error(
          `No version of prompt ${JSON.stringify(name)} with ` +
            (version !== null ? `version ${version}` : `label ${JSON.stringify(label)}`),
        );
      }
      const prompt = PromptClient.toPrompt(rec);
      this.cache.set(key, { at: now, prompt });
      return prompt;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (cached) {
        logger.warn(`getPrompt(${JSON.stringify(name)}): ${msg}; serving cached version ${cached.prompt.version}`);
        return cached.prompt;
      }
      if (opts.fallback !== undefined) {
        logger.warn(`getPrompt(${JSON.stringify(name)}): ${msg}; using fallback`);
        return fallbackPrompt(name, opts.fallback);
      }
      throw e;
    }
  }
}

function fallbackPrompt(name: string, fallback: PromptBody): Prompt {
  return new Prompt(name, null, fallback, Array.isArray(fallback) ? "chat" : "text", {}, [], true);
}

let client: PromptClient | null = null;

/**
 * Configure prompt fetching. Falls back to the GENAI_SPLUNK_URL and
 * GENAI_SPLUNK_TOKEN environment variables.
 */
export function setupPrompts(opts: Partial<PromptClientOptions> = {}): PromptClient {
  const splunkUrl = opts.splunkUrl ?? process.env.GENAI_SPLUNK_URL;
  const token = opts.token ?? process.env.GENAI_SPLUNK_TOKEN;
  if (!splunkUrl || !token) {
    throw new Error("setupPrompts needs splunkUrl and token (or GENAI_SPLUNK_URL / GENAI_SPLUNK_TOKEN)");
  }
  client = new PromptClient({ ...opts, splunkUrl, token });
  return client;
}

/**
 * Fetch a prompt by label (default "production"), or an exact version.
 * `label: "latest"` returns the newest version.
 */
export async function getPrompt(name: string, opts: GetPromptOptions = {}): Promise<Prompt> {
  if (!client) {
    if (process.env.GENAI_SPLUNK_URL && process.env.GENAI_SPLUNK_TOKEN) {
      setupPrompts();
    } else if (opts.fallback !== undefined) {
      return fallbackPrompt(name, opts.fallback);
    } else {
      throw new Error("Call setupPrompts() first");
    }
  }
  return client!.get(name, opts);
}
