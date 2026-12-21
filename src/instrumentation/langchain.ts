/**
 * LangChain.js auto-instrumentation (`@langchain/core`, `langchain`).
 *
 * Traces:
 * - Chat models and LLMs (BaseChatModel.invoke, BaseLLM.invoke)   -> LLM
 * - Chains / LCEL pipelines (RunnableSequence.invoke)             -> CHAIN (parent span)
 * - Agents (AgentExecutor.invoke, langchain 0.x)                  -> AGENT (parent span)
 * - Retrievers (BaseRetriever.invoke)                             -> RETRIEVER
 * - Tools (StructuredTool.invoke)                                 -> TOOL
 * - Embeddings (Embeddings.embedDocuments / embedQuery, when inherited)
 *
 * Chains and agents run as parent spans, so the model, retriever and tool calls
 * made inside them show up as their children in the same trace.
 */
import { extractTokensFromResponse } from "../core/utils.js";
import { BaseInstrumentor, inSpan, loadModuleCopies, observe, pick, type AnyObj, type ModuleOverrides } from "./base.js";

/** Extract model name and provider from a LangChain model instance. */
export function extractModelInfo(instance: AnyObj): { model_name: string; model_provider: string } {
  let modelName = "unknown";
  for (const attr of ["model", "modelName", "model_name", "modelId", "model_id", "repoId", "repo_id"]) {
    const v = instance?.[attr];
    if (v && typeof v === "string") {
      modelName = v;
      break;
    }
  }

  const className = String(instance?.constructor?.name ?? "").toLowerCase();
  let provider = "langchain";
  if (className.includes("openai") || className.includes("gpt")) provider = "openai";
  else if (className.includes("anthropic") || className.includes("claude")) provider = "anthropic";
  else if (className.includes("cohere")) provider = "cohere";
  else if (className.includes("huggingface") || className.includes("hf")) provider = "huggingface";
  else if (className.includes("google") || className.includes("gemini") || className.includes("vertex")) provider = "google";
  else if (className.includes("bedrock")) provider = "aws_bedrock";
  else if (className.includes("ollama")) provider = "ollama";
  else if (className.includes("mistral")) provider = "mistral";
  else if (className.includes("groq")) provider = "groq";

  return { model_name: modelName, model_provider: provider };
}

function className(self: AnyObj): string {
  return self?.constructor?.name ?? "Unknown";
}

export class LangChainInstrumentor extends BaseInstrumentor {
  readonly name = "LangChain";

  protected async doInstrument(modules?: ModuleOverrides): Promise<boolean> {
    const load = (id: string) => loadModuleCopies(id, modules);
    const [chatModels, llms, retrievers, embeddings, tools, runnables, agents] = await Promise.all([
      load("@langchain/core/language_models/chat_models"),
      load("@langchain/core/language_models/llms"),
      load("@langchain/core/retrievers"),
      load("@langchain/core/embeddings"),
      load("@langchain/core/tools"),
      load("@langchain/core/runnables"),
      load("langchain/agents"),
    ]);
    if (![chatModels, llms, retrievers, embeddings, tools, runnables, agents].some((c) => c.length)) return false;

    const llmWrapper = (orig: any) =>
      observe(orig, {
        start: (self) => ({
          span_type: "LLM",
          name: `langchain.${className(self)}.invoke`,
          ...extractModelInfo(self),
        }),
        end: (response) => {
          const [input, output] = extractTokensFromResponse(response);
          return { input_tokens: input, output_tokens: output, total_tokens: input + output };
        },
      });

    for (const m of chatModels) this.wrapMethod(pick(m, "BaseChatModel")?.prototype, "invoke", llmWrapper);
    for (const m of llms) this.wrapMethod(pick(m, "BaseLLM")?.prototype, "invoke", llmWrapper);

    for (const m of retrievers) {
      this.wrapMethod(pick(m, "BaseRetriever")?.prototype, "invoke", (orig) =>
        observe(orig, {
          start: (self) => {
            const store = self?.vectorStore ?? self?.vectorstore ?? self?.vector_store;
            return {
              span_type: "RETRIEVER",
              name: `langchain.${className(self)}.invoke`,
              vector_store: store ? className(store) : "unknown",
            };
          },
          end: (result) => ({ documents_retrieved: Array.isArray(result) ? result.length : 0 }),
        }),
      );
    }

    for (const m of embeddings) {
      const proto = pick(m, "Embeddings")?.prototype;
      for (const method of ["embedDocuments", "embedQuery"]) {
        this.wrapMethod(proto, method, (orig) =>
          observe(orig, {
            start: (self) => ({
              span_type: "EMBEDDING",
              name: `langchain.${className(self)}.${method}`,
              embedding_model: self?.model ?? self?.modelName ?? "unknown",
            }),
          }),
        );
      }
    }

    for (const m of tools) {
      this.wrapMethod(pick(m, "StructuredTool")?.prototype, "invoke", (orig) =>
        observe(orig, {
          start: (self) => ({ span_type: "TOOL", name: "langchain.tool.invoke", tool_name: self?.name ?? className(self) }),
        }),
      );
    }

    for (const m of runnables) {
      this.wrapMethod(pick(m, "RunnableSequence")?.prototype, "invoke", (orig) =>
        inSpan(orig, (self) => ({ span_type: "CHAIN", name: `langchain.${self?.name ?? className(self)}.invoke` })),
      );
    }

    for (const m of agents) {
      this.wrapMethod(pick(m, "AgentExecutor")?.prototype, "invoke", (orig) =>
        inSpan(orig, (self) => {
          const agentName = self?.name ?? className(self);
          return { span_type: "AGENT", name: `langchain.${agentName}.invoke`, fields: { agent_name: agentName } };
        }),
      );
    }
    return true;
  }
}
