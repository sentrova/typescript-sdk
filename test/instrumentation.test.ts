/**
 * Auto-instrumentation against the real SDKs, with their HTTP layer stubbed.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { BaseRetriever } from "@langchain/core/retrievers";
import { Document } from "@langchain/core/documents";
import { tool } from "@langchain/core/tools";
import { RunnableLambda, RunnableSequence } from "@langchain/core/runnables";
import { Settings } from "@llamaindex/core/global";
import { BaseRetriever as LlamaRetriever } from "@llamaindex/core/retriever";
import { BaseQueryEngine } from "@llamaindex/core/query-engine";
import {
  autoInstrument,
  getInstrumentedFrameworks,
  isInstrumented,
  setupTelemetry,
  traceChain,
  uninstrument,
} from "../src/index.js";
import { MemoryExporter, tick } from "./helpers.js";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let mem: MemoryExporter;
let results: Record<string, boolean>;

beforeAll(async () => {
  setupTelemetry({ workflowName: "inst", exporter: new MemoryExporter() });
  results = await autoInstrument();
});
afterAll(() => {
  uninstrument();
});
beforeEach(() => {
  mem = new MemoryExporter();
  setupTelemetry({ workflowName: "inst", exporter: mem });
});

describe("autoInstrument", () => {
  it("instruments every installed framework and is idempotent", async () => {
    expect(results).toEqual({ openai: true, anthropic: true, langchain: true, llamaindex: true, google: true });
    expect(getInstrumentedFrameworks().sort()).toEqual(["anthropic", "google", "langchain", "llamaindex", "openai"]);
    expect(await autoInstrument({ frameworks: ["openai"] })).toEqual({ openai: true });
    expect(isInstrumented("OpenAI")).toBe(true);
  });
});

describe("OpenAI", () => {
  const chatBody = {
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
  };

  it("traces chat completions (ESM copy) and keeps the APIPromise", async () => {
    const client = new OpenAI({ apiKey: "x", fetch: async () => jsonResponse(chatBody) });
    const promise = client.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], temperature: 0.3 });
    expect(typeof (promise as unknown as { withResponse: unknown }).withResponse).toBe("function");
    const res = await promise;
    expect(res.choices[0]!.message.content).toBe("hello");
    await tick();
    expect(mem.spans).toHaveLength(1);
    expect(mem.spans[0]).toMatchObject({
      span_type: "LLM",
      name: "openai.chat.completions.create",
      model_name: "gpt-4o",
      model_provider: "openai",
      temperature: 0.3,
      input_tokens: 12,
      output_tokens: 3,
      total_tokens: 15,
      status: "OK",
    });
  });

  it("traces the CommonJS copy too", async () => {
    const OpenAICjs = createRequire(import.meta.url)("openai").default as typeof OpenAI;
    expect(OpenAICjs).not.toBe(OpenAI);
    const client = new OpenAICjs({ apiKey: "x", fetch: async () => jsonResponse(chatBody) });
    await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] });
    await tick();
    expect(mem.spans).toHaveLength(1);
    expect(mem.spans[0]!.model_name).toBe("gpt-4o-mini");
  });

  it("records API errors", async () => {
    const client = new OpenAI({
      apiKey: "x",
      maxRetries: 0,
      fetch: async () => jsonResponse({ error: { message: "bad key", type: "invalid_request_error" } }, 401),
    });
    await expect(client.chat.completions.create({ model: "gpt-4o", messages: [] })).rejects.toThrow();
    await tick();
    expect(mem.spans[0]).toMatchObject({ status: "ERROR", is_error: 1, error_type: "AuthenticationError" });
  });

  it("traces embeddings and the Responses API", async () => {
    const client = new OpenAI({
      apiKey: "x",
      fetch: async (url) =>
        String(url).includes("/embeddings")
          ? jsonResponse({ object: "list", data: [{ embedding: [0.1], index: 0 }], model: "m", usage: { prompt_tokens: 4, total_tokens: 4 } })
          : jsonResponse({ id: "r", object: "response", output: [], model: "gpt-5", usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 } }),
    });
    await client.embeddings.create({ model: "text-embedding-3-small", input: "x" });
    await client.responses.create({ model: "gpt-5", input: "x" });
    await tick();
    expect(mem.byName("openai.embeddings.create")).toMatchObject({ span_type: "EMBEDDING", embedding_model: "text-embedding-3-small", input_tokens: 4 });
    expect(mem.byName("openai.responses.create")).toMatchObject({ span_type: "LLM", model_name: "gpt-5", input_tokens: 9, output_tokens: 2 });
  });

  it("nests under a traced chain", async () => {
    const client = new OpenAI({ apiKey: "x", fetch: async () => jsonResponse(chatBody) });
    const rag = traceChain("rag")(async () => client.chat.completions.create({ model: "gpt-4o", messages: [] }));
    await rag();
    await tick();
    const llm = mem.byName("openai.chat.completions.create");
    const chain = mem.byName("rag");
    expect(llm.parent_span_id).toBe(chain.span_id);
    expect(llm.trace_id).toBe(chain.trace_id);
  });
});

describe("Anthropic", () => {
  it("traces messages.create", async () => {
    const client = new Anthropic({
      apiKey: "x",
      fetch: async () =>
        jsonResponse({
          id: "m",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "hey" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 20, output_tokens: 7 },
        }),
    });
    const msg = await client.messages.create({ model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    expect(msg.content[0]).toMatchObject({ text: "hey" });
    await tick();
    expect(mem.spans[0]).toMatchObject({
      name: "anthropic.messages.create",
      model_name: "claude-opus-5-5",
      model_provider: "anthropic",
      max_tokens: 100,
      input_tokens: 20,
      output_tokens: 7,
    });
  });
});

describe("Google", () => {
  const geminiBody = {
    candidates: [{ content: { role: "model", parts: [{ text: "gem" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, totalTokenCount: 8 },
  };
  let realFetch: typeof fetch;
  beforeEach(() => {
    realFetch = globalThis.fetch;
    globalThis.fetch = (async () => jsonResponse(geminiBody)) as typeof fetch;
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it("traces @google/genai generateContent", async () => {
    const ai = new GoogleGenAI({ apiKey: "x" });
    const res = await ai.models.generateContent({ model: "gemini-2.5-flash", contents: "hi" });
    expect(res.text).toBe("gem");
    await tick();
    globalThis.fetch = realFetch;
    expect(mem.spans[0]).toMatchObject({ name: "google.generate_content", model_name: "gemini-2.5-flash", model_provider: "google", input_tokens: 6, output_tokens: 2 });
  });

  it("traces @google/generative-ai generateContent", async () => {
    const model = new GoogleGenerativeAI("x").getGenerativeModel({ model: "gemini-1.5-pro" });
    const res = await model.generateContent("hi");
    expect(res.response.text()).toBe("gem");
    await tick();
    globalThis.fetch = realFetch;
    expect(mem.spans[0]).toMatchObject({ name: "google.generate_content", model_name: "gemini-1.5-pro", input_tokens: 6, output_tokens: 2 });
  });
});

describe("LangChain", () => {
  it("traces an LCEL chain with the model as a child span", async () => {
    const model = new FakeListChatModel({ responses: ["fake answer"] });
    const prompt = ChatPromptTemplate.fromMessages([["human", "{q}"]]);
    const chain = prompt.pipe(model);
    const out = await chain.invoke({ q: "hello" });
    expect(out.content).toBe("fake answer");
    await tick();
    const chainSpan = mem.spans.find((s) => s.span_type === "CHAIN")!;
    const llm = mem.spans.find((s) => s.span_type === "LLM")!;
    expect(chainSpan.name).toMatch(/^langchain\..*\.invoke$/);
    expect(llm).toMatchObject({ name: "langchain.FakeListChatModel.invoke", model_provider: "langchain" });
    expect(llm.parent_span_id).toBe(chainSpan.span_id);
    expect(llm.trace_id).toBe(chainSpan.trace_id);
  });

  it("traces retrievers and tools", async () => {
    class MyRetriever extends BaseRetriever {
      lc_namespace = ["test"];
      async _getRelevantDocuments(_q: string) {
        return [new Document({ pageContent: "a" }), new Document({ pageContent: "b" })];
      }
    }
    const docs = await new MyRetriever().invoke("q");
    expect(docs).toHaveLength(2);

    const add = tool(async ({ a, b }: { a: number; b: number }) => String(a + b), {
      name: "adder",
      description: "adds",
      schema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } as never,
    });
    await add.invoke({ a: 1, b: 2 });

    const seq = RunnableSequence.from([RunnableLambda.from((x: number) => x + 1), RunnableLambda.from((x: number) => x * 2)]);
    expect(await seq.invoke(1)).toBe(4);
    await tick();

    expect(mem.byName("langchain.MyRetriever.invoke")).toMatchObject({ span_type: "RETRIEVER", documents_retrieved: 2, vector_store: "unknown" });
    expect(mem.spans.find((s) => s.span_type === "TOOL")).toMatchObject({ tool_name: "adder", name: "langchain.tool.invoke" });
    expect(mem.spans.filter((s) => s.span_type === "CHAIN")).toHaveLength(1);
  });
});

describe("LlamaIndex", () => {
  it("records LLM events, retrievers and query engines in one trace", async () => {
    class MyRetriever extends LlamaRetriever {
      async _retrieve() {
        // An LLM call made while retrieving shows up as a child of the query too.
        Settings.callbackManager.dispatchEvent("llm-start", { id: "l1", messages: [] } as never);
        await tick(5);
        Settings.callbackManager.dispatchEvent("llm-end", {
          id: "l1",
          response: { message: { role: "assistant", content: "x" }, raw: { model: "gpt-4o", usage: { prompt_tokens: 3, completion_tokens: 1 } } },
        } as never);
        return [{ node: {}, score: 1 }, { node: {}, score: 0.5 }] as never;
      }
    }
    const retriever = new MyRetriever();
    class MyEngine extends BaseQueryEngine {
      async _query(query: string) {
        await retriever.retrieve({ query } as never);
        return { message: { content: "done" } } as never;
      }
      protected _getPrompts() {
        return {};
      }
      protected _updatePrompts() {}
      protected _getPromptModules() {
        return {};
      }
    }

    await new MyEngine().query({ query: "what?" } as never);
    await tick(20);
    const q = mem.byName("llamaindex.MyEngine.query");
    const r = mem.byName("llamaindex.MyRetriever.retrieve");
    const llm = mem.byName("llamaindex.llm.chat");
    expect(q.span_type).toBe("CHAIN");
    expect(r).toMatchObject({ span_type: "RETRIEVER", documents_retrieved: 2, parent_span_id: q.span_id, trace_id: q.trace_id });
    expect(llm).toMatchObject({ model_name: "gpt-4o", input_tokens: 3, output_tokens: 1, trace_id: q.trace_id, parent_span_id: q.span_id });
    expect(llm.duration_ms as number).toBeGreaterThan(0);
  });
});

describe("modules option", () => {
  it("patches an SDK class handed over explicitly (bundled apps)", async () => {
    class Completions {
      async create(params: { model: string }) {
        return { usage: { prompt_tokens: 1, completion_tokens: 1 }, model: params.model };
      }
    }
    class FakeOpenAI {
      static Chat = { Completions };
      chat = { completions: new Completions() };
    }
    uninstrument(["openai"]);
    expect((await autoInstrument({ frameworks: ["openai"], modules: { openai: FakeOpenAI } })).openai).toBe(true);
    await new FakeOpenAI().chat.completions.create({ model: "bundled" });
    await tick();
    expect(mem.spans[0]).toMatchObject({ name: "openai.chat.completions.create", model_name: "bundled", total_tokens: 2 });
  });
});

describe("uninstrument", () => {
  it("restores the original methods", async () => {
    const before = OpenAI.Chat.Completions.prototype.create;
    expect(uninstrument(["openai"])).toEqual({ openai: true });
    expect(OpenAI.Chat.Completions.prototype.create).not.toBe(before);
    expect(isInstrumented("openai")).toBe(false);
    const client = new OpenAI({ apiKey: "x", fetch: async () => jsonResponse({ choices: [], usage: {} }) });
    await client.chat.completions.create({ model: "gpt-4o", messages: [] });
    await tick();
    expect(mem.spans).toHaveLength(0);
    expect((await autoInstrument({ frameworks: ["openai"] })).openai).toBe(true);
  });

  it("passes calls through when telemetry was never set up for them", async () => {
    // Simulates a call before setupTelemetry: the wrapper must not throw.
    const { observe } = await import("../src/instrumentation/base.js");
    const wrapped = observe(function (this: unknown, x: number) {
      return x * 2;
    }, { start: () => ({ span_type: "LLM", name: "n" }) });
    expect(wrapped(2)).toBe(4);
  });
});
