import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CloudWatchExporter,
  ConsoleExporter,
  DatadogExporter,
  ElasticsearchExporter,
  FileExporter,
  LokiExporter,
  MultiExporter,
  OTLPExporter,
  PrometheusExporter,
  SplunkHECExporter,
  setupTelemetry,
  traceLlm,
} from "../src/index.js";
import { MemoryExporter, startServer, tick } from "./helpers.js";

const span = (extra: Record<string, unknown> = {}) => ({
  trace_id: "a".repeat(32),
  span_id: "b".repeat(16),
  span_type: "LLM",
  name: "chat",
  workflow_name: "wf",
  timestamp: "2026-12-20T18:00:00.250Z",
  duration_ms: 12.5,
  status: "OK",
  is_error: 0,
  model_name: "gpt-4o",
  model_provider: "openai",
  input_tokens: 10,
  output_tokens: 5,
  ...extra,
});

let closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.map((c) => c()));
  closers = [];
});
async function server(respond?: Parameters<typeof startServer>[0]) {
  const s = await startServer(respond);
  closers.push(s.close);
  return s;
}

describe("SplunkHECExporter", () => {
  it("posts events with index, sourcetype and event time; scores go to the score index", async () => {
    const s = await server();
    const exp = new SplunkHECExporter({ hecUrl: s.url + "/", hecToken: "tok" });
    expect(exp.hecUrl).toBe(s.url + "/services/collector/event");
    expect(await exp.export(span())).toBe(true);
    expect(await exp.export({ span_type: "SCORE", name: "x", timestamp: "bad" })).toBe(true);
    const [a, b] = s.requests;
    expect(a!.url).toBe("/services/collector/event");
    expect(a!.headers.authorization).toBe("Splunk tok");
    const ev = JSON.parse(a!.body);
    expect(ev).toMatchObject({ index: "genai_traces", sourcetype: "genai:trace", source: "genai-telemetry", time: 1797789600.25 });
    expect(ev.event.model_name).toBe("gpt-4o");
    const sc = JSON.parse(b!.body);
    expect(sc).toMatchObject({ index: "genai_evals", sourcetype: "genai:score" });
    expect(sc).not.toHaveProperty("time");
  });

  it("batches and flushes", async () => {
    const s = await server();
    const exp = new SplunkHECExporter({ hecUrl: s.url, hecToken: "t", batchSize: 3, flushInterval: 60 });
    exp.start();
    await exp.export(span());
    await exp.export(span());
    expect(s.requests).toHaveLength(0);
    await exp.export(span()); // batch full
    await exp.flush();
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]!.body.split("\n")).toHaveLength(3);
    await exp.export(span());
    await exp.stop(); // flushes the rest
    expect(s.requests).toHaveLength(2);
  });

  it("returns false on HTTP errors and unreachable hosts", async () => {
    const s = await server(() => ({ status: 403, body: "denied" }));
    expect(await new SplunkHECExporter({ hecUrl: s.url, hecToken: "t" }).export(span())).toBe(false);
    expect(await new SplunkHECExporter({ hecUrl: "http://127.0.0.1:1", hecToken: "t" }).export(span())).toBe(false);
  });
});

describe("ElasticsearchExporter", () => {
  it("uses the bulk API with dated index, @timestamp and auth", async () => {
    const s = await server();
    const exp = new ElasticsearchExporter({ hosts: [s.url], apiKey: "k" });
    expect(await exp.export(span())).toBe(true);
    const r = s.requests[0]!;
    expect(r.url).toBe("/_bulk");
    expect(r.headers.authorization).toBe("ApiKey k");
    const [action, doc] = r.body.trim().split("\n").map((l) => JSON.parse(l));
    expect(action.index._index).toMatch(/^genai-traces-\d{4}\.\d{2}\.\d{2}$/);
    expect(doc["@timestamp"]).toBe("2026-12-20T18:00:00.250Z");

    const basic = new ElasticsearchExporter({ hosts: [s.url], username: "u", password: "p" });
    await basic.export(span());
    expect(s.requests[1]!.headers.authorization).toBe("Basic " + Buffer.from("u:p").toString("base64"));
    expect(await basic.healthCheck()).toBe(true);
  });
});

describe("OTLPExporter", () => {
  it("converts spans to OTLP JSON", async () => {
    const s = await server();
    const exp = new OTLPExporter({ endpoint: s.url, serviceName: "svc", batchSize: 1, headers: { "x-key": "1" } });
    expect(await exp.export(span({ parent_span_id: "c".repeat(16), temperature: 0.5, tags: ["a"], is_error: 1 }))).toBe(true);
    const r = s.requests[0]!;
    expect(r.url).toBe("/v1/traces");
    expect(r.headers["x-key"]).toBe("1");
    const body = JSON.parse(r.body);
    const rs = body.resourceSpans[0];
    expect(rs.resource.attributes[0]).toEqual({ key: "service.name", value: { stringValue: "svc" } });
    expect(rs.scopeSpans[0].scope.name).toBe("genai-telemetry");
    const o = rs.scopeSpans[0].spans[0];
    expect(o).toMatchObject({ traceId: "a".repeat(32), spanId: "b".repeat(16), parentSpanId: "c".repeat(16), kind: 1, status: { code: 2 } });
    expect(o.startTimeUnixNano).toBe("1797789600250000000");
    expect(o.endTimeUnixNano).toBe("1797789600262500000");
    const attr = Object.fromEntries(o.attributes.map((a: any) => [a.key, a.value]));
    expect(attr.input_tokens).toEqual({ intValue: "10" });
    expect(attr.temperature).toEqual({ doubleValue: 0.5 });
    expect(attr.model_name).toEqual({ stringValue: "gpt-4o" });
    expect(attr.tags).toEqual({ stringValue: '["a"]' });
    expect(attr).not.toHaveProperty("trace_id");
  });
});

describe("DatadogExporter", () => {
  it("sends log entries with tags", async () => {
    const s = await server(() => ({ status: 202 }));
    const exp = new DatadogExporter({ apiKey: "dd", batchSize: 1 });
    expect(exp.endpoint).toBe("https://http-intake.logs.datadoghq.com/api/v2/logs");
    (exp as unknown as { endpoint: string }).endpoint = s.url + "/api/v2/logs";
    expect(await exp.export(span())).toBe(true);
    const r = s.requests[0]!;
    expect(r.headers["dd-api-key"]).toBe("dd");
    const [log] = JSON.parse(r.body);
    expect(log).toMatchObject({ ddsource: "genai-telemetry", hostname: "wf", service: "genai-app" });
    expect(log.ddtags).toBe("env:production,service:genai-app,span_type:LLM,model:gpt-4o");
    expect(JSON.parse(log.message).name).toBe("chat");
  });
});

describe("PrometheusExporter", () => {
  it("pushes counters and the last duration", async () => {
    const s = await server();
    const exp = new PrometheusExporter({ pushgatewayUrl: s.url, jobName: "job" });
    await exp.export(span());
    await exp.export(span({ is_error: 1, input_tokens: 1, output_tokens: 1, model_name: 'we"ird' }));
    const r = s.requests[1]!;
    expect(r.url).toBe("/metrics/job/job");
    expect(r.body).toContain('llm_requests_total{model="we\\"ird",provider="openai",workflow="wf"} 2');
    expect(r.body).toContain("llm_errors_total");
    expect(r.body).toContain('llm_input_tokens_total{model="we\\"ird",provider="openai"} 11');
    expect(r.body).toContain("llm_duration_seconds{");
    expect(r.body).toMatch(/ 0\.0125\n$/);
  });
});

describe("LokiExporter", () => {
  it("groups spans into streams by labels", async () => {
    const s = await server(() => ({ status: 204, body: "" }));
    const exp = new LokiExporter({ url: s.url, tenantId: "t1", batchSize: 1 });
    expect(await exp.export(span())).toBe(true);
    const r = s.requests[0]!;
    expect(r.url).toBe("/loki/api/v1/push");
    expect(r.headers["x-scope-orgid"]).toBe("t1");
    const body = JSON.parse(r.body);
    expect(body.streams[0].stream).toEqual({ job: "genai-telemetry", span_type: "LLM", model_name: "gpt-4o", workflow_name: "wf" });
    expect(body.streams[0].values[0][0]).toMatch(/^\d{19}$/);

    const payload = exp.buildPayload([span(), span(), span({ span_type: "TOOL" })]);
    expect(payload.streams).toHaveLength(2);
  });
});

describe("CloudWatchExporter", () => {
  it("puts log events and creates the group/stream when missing", async () => {
    const sent: any[] = [];
    let first = true;
    const client = {
      async send(cmd: any) {
        sent.push(cmd);
        const name = cmd.constructor.name;
        if (name === "PutLogEventsCommand" && first) {
          first = false;
          const e = new Error("missing");
          e.name = "ResourceNotFoundException";
          throw e;
        }
        return { nextSequenceToken: "tok" };
      },
    };
    const exp = new CloudWatchExporter({ logGroup: "/g", logStream: "s", client, batchSize: 1 });
    expect(await exp.export(span())).toBe(true);
    expect(sent.map((c) => c.constructor.name)).toEqual([
      "PutLogEventsCommand",
      "CreateLogGroupCommand",
      "CreateLogStreamCommand",
      "PutLogEventsCommand",
    ]);
    expect(sent[0].input.logEvents[0].message).toContain('"gpt-4o"');
    await exp.export(span());
    expect(sent[4].input.sequenceToken).toBe("tok");
  });
});

describe("FileExporter", () => {
  it("appends JSON lines and rotates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gt-"));
    const file = path.join(dir, "traces.jsonl");
    const exp = new FileExporter({ filePath: file, rotateSizeMb: 0.0002 }); // ~200 bytes
    for (let i = 0; i < 3; i++) expect(await exp.export(span({ i }))).toBe(true);
    const files = fs.readdirSync(dir);
    expect(files.length).toBeGreaterThan(1);
    const current = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(JSON.parse(current[current.length - 1]!).i).toBe(2);
    expect(await new FileExporter(path.join(dir, "missing", "x.jsonl")).export(span())).toBe(false);
  });
});

describe("ConsoleExporter", () => {
  it("formats a line like the Python SDK", async () => {
    const lines: string[] = [];
    const exp = new ConsoleExporter({ colored: false, verbose: true, write: (l) => lines.push(l) });
    await exp.export(span());
    expect(lines[0]).toBe(
      "[LLM         ] chat                           |     12.5ms | OK    | gpt-4o | in:10 out:5 total:15",
    );
    expect(lines[1]).toContain('"trace_id"');
    const colored: string[] = [];
    await new ConsoleExporter({ write: (l) => colored.push(l) }).export(span({ status: "ERROR" }));
    expect(colored[0]).toContain("\x1b[94m[LLM");
    expect(colored[0]).toContain("\x1b[91mERROR");
  });
});

describe("MultiExporter", () => {
  it("fans out, gives each exporter its own copy, and succeeds if any succeeds", async () => {
    const a = new MemoryExporter();
    const failing = new (class extends MemoryExporter {
      override async export(s: Record<string, unknown>): Promise<boolean> {
        s.mutated = true;
        throw new Error("down");
      }
    })();
    const multi = new MultiExporter([failing, a]);
    expect(await multi.export(span())).toBe(true);
    expect(a.spans[0]).not.toHaveProperty("mutated");
    expect(await new MultiExporter([failing]).export(span())).toBe(false);
    expect(await multi.healthCheck()).toBe(true);
  });
});

describe("setupTelemetry wiring", () => {
  it("sends decorator spans to Splunk via the string config", async () => {
    const s = await server();
    const t = setupTelemetry({ workflowName: "wf", exporter: "splunk", splunkUrl: s.url, splunkToken: "x", splunkIndex: "idx" });
    const f = traceLlm("gpt-4o")(async () => ({ usage: { prompt_tokens: 1, completion_tokens: 2 } }));
    await f();
    await t.flush();
    expect(JSON.parse(s.requests[0]!.body)).toMatchObject({ index: "idx", event: { model_name: "gpt-4o", total_tokens: 3 } });
    await t.shutdown();
  });

  it("accepts a list of exporter configs", async () => {
    const s = await server();
    const t = setupTelemetry({
      workflowName: "wf",
      exporter: [
        { type: "splunk", url: s.url, token: "x" },
        { type: "otlp", endpoint: s.url, batchSize: 1 },
      ],
    });
    await t.sendSpan({ span_type: "TOOL", name: "x" });
    await t.flush();
    await tick();
    expect(s.requests.map((r) => r.url).sort()).toEqual(["/services/collector/event", "/v1/traces"]);
    await t.shutdown();
  });
});
