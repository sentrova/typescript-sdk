/**
 * OpenAI Node SDK auto-instrumentation (package `openai`).
 *
 * Traces:
 * - Chat completions (`client.chat.completions.create`)
 * - Responses API (`client.responses.create`)
 * - Embeddings (`client.embeddings.create`)
 *
 * The SDK's methods are async, so one wrapper covers what the Python SDK does
 * with separate sync and async wrappers.
 */
import { extractTokensFromResponse } from "../core/utils.js";
import { BaseInstrumentor, loadModuleCopies, observe, pick, type ModuleOverrides } from "./base.js";

function llmEnd(result: unknown) {
  const [input, output] = extractTokensFromResponse(result);
  return { input_tokens: input, output_tokens: output, total_tokens: input + output };
}

export class OpenAIInstrumentor extends BaseInstrumentor {
  readonly name = "OpenAI";

  protected async doInstrument(modules?: ModuleOverrides): Promise<boolean> {
    const copies = await loadModuleCopies("openai", modules);
    if (!copies.length) return false;

    for (const mod of copies) {
      // Accept the module, its default export (the OpenAI class) or an OpenAI client class passed directly.
      const root = pick(mod, "OpenAI") ?? (typeof mod === "function" ? mod : pick(mod, "default"));
      if (!root) continue;

      this.wrapMethod(pick(root, "Chat", "Completions")?.prototype, "create", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "LLM",
            name: "openai.chat.completions.create",
            model_name: params?.model ?? "unknown",
            model_provider: "openai",
            temperature: params?.temperature,
            max_tokens: params?.max_tokens ?? params?.max_completion_tokens,
            ...(params?.stream ? { streaming: true } : {}),
          }),
          end: llmEnd,
        }),
      );

      this.wrapMethod(pick(root, "Responses")?.prototype, "create", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "LLM",
            name: "openai.responses.create",
            model_name: params?.model ?? "unknown",
            model_provider: "openai",
            temperature: params?.temperature,
            max_tokens: params?.max_output_tokens,
            ...(params?.stream ? { streaming: true } : {}),
          }),
          end: llmEnd,
        }),
      );

      this.wrapMethod(pick(root, "Embeddings")?.prototype, "create", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "EMBEDDING",
            name: "openai.embeddings.create",
            embedding_model: params?.model ?? "text-embedding-ada-002",
            embedding_dimensions: params?.dimensions,
          }),
          end: (result) => ({ input_tokens: Number(result?.usage?.total_tokens) || 0 }),
        }),
      );
    }
    return true;
  }
}
