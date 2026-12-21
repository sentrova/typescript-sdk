/**
 * LlamaIndex.TS auto-instrumentation (`@llamaindex/core`, used by `llamaindex`).
 *
 * Traces:
 * - Query engines (BaseQueryEngine.query)          -> CHAIN (parent span)
 * - Retrievers (BaseRetriever.retrieve)            -> RETRIEVER
 * - LLM calls (every provider)                     -> LLM, via LlamaIndex's
 *   own "llm-start" / "llm-end" events, so chat() and complete() of any LLM
 *   class are covered without patching each provider
 * - Embeddings (BaseEmbedding.getQueryEmbedding, getTextEmbeddingsBatch)
 */
import { performance } from "node:perf_hooks";
import { getTelemetryOrNull } from "../core/telemetry.js";
import { roundMs } from "../core/ids.js";
import { extractTokensFromResponse } from "../core/utils.js";
import { BaseInstrumentor, inSpan, loadModuleCopies, observe, pick, type AnyObj, type ModuleOverrides } from "./base.js";

function className(self: AnyObj): string {
  return self?.constructor?.name ?? "Unknown";
}

export class LlamaIndexInstrumentor extends BaseInstrumentor {
  readonly name = "LlamaIndex";

  protected async doInstrument(modules?: ModuleOverrides): Promise<boolean> {
    const load = (id: string) => loadModuleCopies(id, modules, { single: true });
    const [queryEngines, retrievers, embeddings, globals] = await Promise.all([
      load("@llamaindex/core/query-engine"),
      load("@llamaindex/core/retriever"),
      load("@llamaindex/core/embeddings"),
      load("@llamaindex/core/global"),
    ]);
    if (![queryEngines, retrievers, embeddings, globals].some((c) => c.length)) return false;

    for (const m of queryEngines) {
      this.wrapMethod(pick(m, "BaseQueryEngine")?.prototype, "query", (orig) =>
        inSpan(orig, (self) => ({ span_type: "CHAIN", name: `llamaindex.${className(self)}.query` })),
      );
    }

    for (const m of retrievers) {
      this.wrapMethod(pick(m, "BaseRetriever")?.prototype, "retrieve", (orig) =>
        observe(orig, {
          start: (self) => ({
            span_type: "RETRIEVER",
            name: `llamaindex.${className(self)}.retrieve`,
            vector_store: "llamaindex",
          }),
          end: (result) => ({ documents_retrieved: Array.isArray(result) ? result.length : 0 }),
        }),
      );
    }

    for (const m of embeddings) {
      const proto = pick(m, "BaseEmbedding")?.prototype;
      for (const method of ["getQueryEmbedding", "getTextEmbeddingsBatch"]) {
        this.wrapMethod(proto, method, (orig) =>
          observe(orig, {
            start: (self) => ({
              span_type: "EMBEDDING",
              name: `llamaindex.${className(self)}.${method}`,
              embedding_model: self?.model ?? self?.modelName ?? "unknown",
            }),
          }),
        );
      }
    }

    // LLM calls: subscribe to LlamaIndex's llm-start / llm-end events.
    const seenManagers = new Set<AnyObj>();
    for (const m of globals) {
      const manager = pick(m, "Settings")?.callbackManager;
      if (!manager || typeof manager.on !== "function" || seenManagers.has(manager)) continue;
      seenManagers.add(manager);

      const starts = new Map<string, number>();
      const onStart = (event: AnyObj) => {
        const id = event?.detail?.id;
        if (id) starts.set(id, performance.now());
      };
      const onEnd = (event: AnyObj) => {
        const telemetry = getTelemetryOrNull();
        const detail = event?.detail ?? {};
        const started = detail.id ? starts.get(detail.id) : undefined;
        if (detail.id) starts.delete(detail.id);
        if (!telemetry) return;
        const response = detail.response ?? {};
        const raw = Array.isArray(response.raw) ? response.raw[response.raw.length - 1] : response.raw;
        let [input, output] = extractTokensFromResponse(raw);
        if (!input && !output) [input, output] = extractTokensFromResponse(response.message?.options ?? {});
        void telemetry.sendSpan({
          span_type: "LLM",
          name: "llamaindex.llm.chat",
          model_name: raw?.model ?? "unknown",
          model_provider: "llamaindex",
          duration_ms: started === undefined ? 0 : roundMs(performance.now() - started),
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        });
      };
      manager.on("llm-start", onStart);
      manager.on("llm-end", onEnd);
      this.onUninstrument(() => {
        manager.off?.("llm-start", onStart);
        manager.off?.("llm-end", onEnd);
      });
    }
    return true;
  }
}
