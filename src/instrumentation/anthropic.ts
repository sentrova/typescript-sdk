/**
 * Anthropic Node SDK auto-instrumentation (package `@anthropic-ai/sdk`).
 *
 * Traces `client.messages.create` (including `stream: true` calls; token
 * counts are only available for non-streaming responses).
 */
import { extractTokensFromResponse } from "../core/utils.js";
import { BaseInstrumentor, loadModuleCopies, observe, pick, type ModuleOverrides } from "./base.js";

export class AnthropicInstrumentor extends BaseInstrumentor {
  readonly name = "Anthropic";

  protected async doInstrument(modules?: ModuleOverrides): Promise<boolean> {
    const copies = await loadModuleCopies("@anthropic-ai/sdk", modules);
    if (!copies.length) return false;

    for (const mod of copies) {
      const root = pick(mod, "Anthropic") ?? (typeof mod === "function" ? mod : pick(mod, "default"));
      if (!root) continue;
      this.wrapMethod(pick(root, "Messages")?.prototype, "create", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "LLM",
            name: "anthropic.messages.create",
            model_name: params?.model ?? "unknown",
            model_provider: "anthropic",
            temperature: params?.temperature,
            max_tokens: params?.max_tokens,
            ...(params?.stream ? { streaming: true } : {}),
          }),
          end: (result) => {
            const [input, output] = extractTokensFromResponse(result);
            return { input_tokens: input, output_tokens: output, total_tokens: input + output };
          },
        }),
      );
    }
    return true;
  }
}
