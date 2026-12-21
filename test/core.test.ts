import { beforeEach, describe, expect, it } from "vitest";
import {
  Span,
  getCurrentSpanId,
  getCurrentTraceId,
  getTelemetry,
  score,
  setupTelemetry,
  traceAgent,
  traceChain,
  traceContext,
  traceEmbedding,
  traceLlm,
  traceRetrieval,
  traceTool,
  updateCurrentSpan,
  updateCurrentTrace,
} from "../src/index.js";
import { MemoryExporter, tick } from "./helpers.js";

let mem: MemoryExporter;

beforeEach(() => {
  mem = new MemoryExporter();
  setupTelemetry({ workflowName: "test-app", exporter: mem });
});

const openaiResponse = (text = "hi") => ({
  choices: [{ message: { content: text } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

describe("decorators", () => {
  it("traces a sync LLM call with tokens", () => {
    const chat = traceLlm({ modelName: "gpt-4o" })((msg: string) => openaiResponse(msg));
    const res = chat("hello");
    expect(res.choices[0]!.message.content).toBe("hello");
    expect(mem.spans).toHaveLength(1);
    const s = mem.spans[0]!;
    expect(s).toMatchObject({
      span_type: "LLM",
      name: "anonymous",
      model_name: "gpt-4o",
      model_provider: "openai",
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      status: "OK",
      is_error: 0,
      workflow_name: "test-app",
    });
    expect(s.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(s.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(s).not.toHaveProperty("parent_span_id");
  });

  it("uses the function name and supports extractContent", async () => {
    async function answer(q: string) {
      return openaiResponse(`A: ${q}`);
    }
    const traced = traceLlm({ modelName: "gpt-4o", extractContent: true, promptName: "p", promptVersion: 3 })(answer);
    const text = await traced("why");
    expect(text).toBe("A: why");
    expect(mem.spans[0]).toMatchObject({ name: "answer", prompt_name: "p", prompt_version: "3", input_tokens: 10 });
  });

  it("nests spans and keeps one trace", async () => {
    const retrieve = traceRetrieval({ vectorStore: "pinecone" })(async (_q: string) => ["a", "b", "c"]);
    const llm = traceLlm({ modelName: "claude", modelProvider: "anthropic" })(async () => ({
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 7, output_tokens: 3 },
    }));
    const rag = traceChain("rag")(async (q: string) => {
      const docs = await retrieve(q);
      await llm();
      return docs.length;
    });

    expect(await rag("q")).toBe(3);
    await tick();
    expect(mem.spans.map((s) => s.span_type)).toEqual(["RETRIEVER", "LLM", "CHAIN"]);
    const chain = mem.byName("rag");
    const [r, l] = mem.spans;
    expect(r!.trace_id).toBe(chain.trace_id);
    expect(l!.trace_id).toBe(chain.trace_id);
    expect(r!.parent_span_id).toBe(chain.span_id);
    expect(l!.parent_span_id).toBe(chain.span_id);
    expect(r!.documents_retrieved).toBe(3);
    expect(l).toMatchObject({ input_tokens: 7, output_tokens: 3, model_provider: "anthropic" });
  });

  it("starts a new trace for each top-level call", async () => {
    const f = traceChain("c")(async () => getCurrentTraceId());
    const a = await f();
    const b = await f();
    expect(a).not.toBe(b);
    expect(getCurrentTraceId()).toBeNull();
  });

  it("keeps concurrent top-level calls in separate traces", async () => {
    const inner = traceTool("t")(async (ms: number) => {
      await tick(ms);
      return getCurrentTraceId();
    });
    const outer = traceAgent({ agentName: "a", agentType: "react" })(async (ms: number) => inner(ms));
    const [x, y] = await Promise.all([outer(30), outer(5)]);
    expect(x).not.toBe(y);
    await tick();
    const tools = mem.spans.filter((s) => s.span_type === "TOOL");
    const agents = mem.spans.filter((s) => s.span_type === "AGENT");
    for (const t of tools) {
      const parent = agents.find((a) => a.span_id === t.parent_span_id)!;
      expect(parent.trace_id).toBe(t.trace_id);
    }
    expect(agents[0]).toMatchObject({ agent_name: "a", agent_type: "react" });
  });

  it("records errors and rethrows (sync and async)", async () => {
    const bad = traceTool("boom")(() => {
      throw new TypeError("nope");
    });
    expect(() => bad()).toThrow("nope");
    const badAsync = traceTool("boom2")(async () => {
      throw new RangeError("later");
    });
    await expect(badAsync()).rejects.toThrow("later");
    await tick();
    expect(mem.spans[0]).toMatchObject({ status: "ERROR", is_error: 1, error_message: "nope", error_type: "TypeError", tool_name: "boom" });
    expect(mem.spans[1]).toMatchObject({ status: "ERROR", error_type: "RangeError", tool_name: "boom2" });
  });

  it("captures content when enabled, with truncation", async () => {
    setupTelemetry({ workflowName: "t", exporter: mem, captureContent: true, maxContentLength: 12 });
    const llm = traceLlm("gpt-4o")(async (q: string) => openaiResponse(`answer to ${q}`));
    await llm("short");
    await tick();
    expect(mem.spans[0]!.prompt_text).toBe("short");
    expect(mem.spans[0]!.response_text).toBe("answer to sh... [truncated 3 chars]");
  });

  it("records only the embedding count, not vectors", async () => {
    setupTelemetry({ workflowName: "t", exporter: mem, captureContent: true });
    const embed = traceEmbedding("text-embedding-3-small")(async (_t: string[]) => ({
      data: [{ embedding: [0.1] }, { embedding: [0.2] }],
      usage: { prompt_tokens: 4, total_tokens: 4 },
    }));
    await embed(["a", "b"]);
    await tick();
    expect(mem.spans[0]).toMatchObject({ embedding_model: "text-embedding-3-small", input_tokens: 4, response_text: "2 embedding(s)" });
  });

  it("works as a TypeScript 5 method decorator and keeps `this`", async () => {
    // What `@traceLlm(...)` on a method compiles to under TS 5 standard decorators.
    class Bot {
      prefix = "bot:";
      async chat(msg: string) {
        return openaiResponse(this.prefix + msg);
      }
    }
    Bot.prototype.chat = traceLlm({ modelName: "gpt-4o" })(
      async function (this: Bot, msg: string) {
        return openaiResponse(this.prefix + msg);
      },
      { kind: "method", name: "chat" },
    );
    const r = await new Bot().chat("x");
    expect(r.choices[0]!.message.content).toBe("bot:x");
    await tick();
    expect(mem.spans[0]!.name).toBe("chat");
  });

  it("works as a legacy decorator", () => {
    const desc = { value: function hello() { return "hi"; }, writable: true, configurable: true, enumerable: false };
    const out = traceTool("legacy")({}, "hello", desc);
    expect((out.value as () => string)()).toBe("hi");
    expect(mem.spans[0]!.name).toBe("hello");
  });
});

describe("trace context, attributes and scores", () => {
  it("groups calls into one trace and tags every span", async () => {
    setupTelemetry({ workflowName: "t", exporter: mem, environment: "prod", release: "1.2" });
    const step = traceChain("step")(async () => getCurrentTraceId());
    const tid = await traceContext({ session_id: "s1", user_id: "u1", tags: ["beta"] }, async (traceId) => {
      const a = await step();
      updateCurrentTrace({ tags: ["vip", "beta"], metadata: { k: 1 } });
      const b = await step();
      expect(a).toBe(traceId);
      expect(b).toBe(traceId);
      return traceId;
    });
    await tick();
    expect(mem.spans.every((s) => s.trace_id === tid)).toBe(true);
    expect(mem.spans[0]).toMatchObject({ session_id: "s1", user_id: "u1", tags: ["beta"], environment: "prod", release: "1.2" });
    expect(mem.spans[1]).toMatchObject({ tags: ["beta", "vip"], metadata: { k: 1 } });
    expect(getCurrentTraceId()).toBeNull();
  });

  it("updateCurrentSpan adds attributes to the running span", async () => {
    const f = traceChain("c")(async () => {
      updateCurrentSpan({ prompt_name: "x", ignored: undefined });
      return getCurrentSpanId();
    });
    const id = await f();
    await tick();
    expect(mem.spans[0]).toMatchObject({ span_id: id, prompt_name: "x" });
    expect(mem.spans[0]).not.toHaveProperty("ignored");
  });

  it("scores the current trace or an explicit one", async () => {
    const f = traceChain("c")(async () => {
      await score("correctness", 0.8);
      await score("helpful", true, { comment: "nice" });
      await score("tone", "friendly", { metadata: { judge: "gpt" } });
      return getCurrentTraceId();
    });
    const tid = await f();
    await score("user_feedback", 1, { traceId: tid!, spanId: "abc" });
    const scores = mem.spans.filter((s) => s.span_type === "SCORE");
    expect(scores).toHaveLength(4);
    expect(scores[0]).toMatchObject({ trace_id: tid, score_data_type: "NUMERIC", score_value: 0.8, score_source: "api" });
    expect(scores[1]).toMatchObject({ score_data_type: "BOOLEAN", score_value: 1, comment: "nice" });
    expect(scores[2]).toMatchObject({ score_data_type: "CATEGORICAL", score_string: "friendly", metadata: { judge: "gpt" } });
    expect(scores[3]).toMatchObject({ trace_id: tid, span_id: "abc", score_value: 1 });
    expect(() => score("x", 1)).toThrow(/traceId/);
  });

  it("newTrace() prepares the id of the next top-level span", async () => {
    const t = getTelemetry();
    const id = t.newTrace();
    const f = traceChain("c")(async () => getCurrentTraceId());
    expect(await f()).toBe(id);
    expect(await f()).not.toBe(id);
  });
});

describe("manual spans", () => {
  it("startSpan gives a Span to fill in", async () => {
    const t = getTelemetry();
    const out = await t.startSpan("rerank", "TOOL", async (span) => {
      span.setAttribute("candidates", 5);
      span.tool_name = "reranker";
      return 42;
    });
    expect(out).toBe(42);
    expect(mem.spans[0]).toMatchObject({ name: "rerank", span_type: "TOOL", candidates: 5, tool_name: "reranker", status: "OK" });
  });

  it("sendSpan inside a span becomes its child", async () => {
    const t = getTelemetry();
    await traceChain("parent")(async () => {
      await t.sendSpan({ span_type: "LLM", name: "child", duration_ms: 12, model_name: "m", empty: "" });
    })();
    const child = mem.byName("child");
    const parent = mem.byName("parent");
    expect(child.parent_span_id).toBe(parent.span_id);
    expect(child.trace_id).toBe(parent.trace_id);
    expect(child).not.toHaveProperty("empty");
  });

  it("Span.toDict drops empty optional fields but keeps LLM tokens", () => {
    const s = new Span({ trace_id: "t", span_id: "s", name: "n", span_type: "LLM", model_name: "m" });
    s.finish();
    const d = s.toDict();
    expect(d).toMatchObject({ input_tokens: 0, output_tokens: 0, model_name: "m", status: "OK" });
    expect(d).not.toHaveProperty("documents_retrieved");
    s.finish(new Error("bad"));
    expect(s.toDict()).toMatchObject({ status: "ERROR", is_error: 1, error_message: "bad", error_type: "Error" });
  });
});

describe("setup", () => {
  it("builds a MultiExporter when console is added", () => {
    const t = setupTelemetry({ workflowName: "x", exporter: mem, console: true });
    expect(t.exporter.constructor.name).toBe("MultiExporter");
  });

  it("rejects unknown exporters and missing Splunk settings", () => {
    expect(() => setupTelemetry({ workflowName: "x", exporter: "nope" as never })).toThrow(/Unknown exporter/);
    expect(() => setupTelemetry({ workflowName: "x", exporter: "splunk" })).toThrow(/splunkUrl/);
  });
});
