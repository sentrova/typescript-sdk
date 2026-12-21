/**
 * Google Gemini auto-instrumentation.
 *
 * Supports both Node SDKs:
 * - `@google/genai` (current SDK): `ai.models.generateContent`, `ai.models.embedContent`
 * - `@google/generative-ai` (older SDK): `model.generateContent`, `model.embedContent`,
 *   `model.batchEmbedContents`
 */
import { BaseInstrumentor, loadModuleCopies, observe, pick, type ModuleOverrides } from "./base.js";

function geminiTokens(result: any) {
  const usage = result?.usageMetadata ?? result?.response?.usageMetadata;
  const input = Number(usage?.promptTokenCount) || 0;
  const output = Number(usage?.candidatesTokenCount) || 0;
  return { input_tokens: input, output_tokens: output, total_tokens: input + output };
}

function stripModels(name: unknown): string {
  return typeof name === "string" ? name.replace(/^models\//, "") : "gemini";
}

export class GoogleAIInstrumentor extends BaseInstrumentor {
  readonly name = "Google";

  protected async doInstrument(modules?: ModuleOverrides): Promise<boolean> {
    const [genai, legacy] = await Promise.all([
      loadModuleCopies("@google/genai", modules),
      loadModuleCopies("@google/generative-ai", modules),
    ]);
    if (!genai.length && !legacy.length) return false;

    // @google/genai: the public generateContent/embedContent are per-instance
    // arrow functions, so patch the prototype methods they call. Each patched
    // call is one request to the API (automatic function calling makes several).
    for (const mod of genai) {
      const proto = pick(mod, "Models")?.prototype;
      this.wrapMethod(proto, "generateContentInternal", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "LLM",
            name: "google.generate_content",
            model_name: stripModels(params?.model),
            model_provider: "google",
            temperature: params?.config?.temperature,
            max_tokens: params?.config?.maxOutputTokens,
          }),
          end: geminiTokens,
        }),
      );
      this.wrapMethod(proto, "embedContentInternal", (orig) =>
        observe(orig, {
          start: (_self, [params]) => ({
            span_type: "EMBEDDING",
            name: "google.embed_content",
            embedding_model: stripModels(params?.model ?? "embedding-001"),
          }),
        }),
      );
    }

    // @google/generative-ai
    for (const mod of legacy) {
      const proto = pick(mod, "GenerativeModel")?.prototype;
      this.wrapMethod(proto, "generateContent", (orig) =>
        observe(orig, {
          start: (self) => ({
            span_type: "LLM",
            name: "google.generate_content",
            model_name: stripModels(self?.model),
            model_provider: "google",
            temperature: self?.generationConfig?.temperature,
            max_tokens: self?.generationConfig?.maxOutputTokens,
          }),
          end: geminiTokens,
        }),
      );
      for (const method of ["embedContent", "batchEmbedContents"]) {
        this.wrapMethod(proto, method, (orig) =>
          observe(orig, {
            start: (self) => ({
              span_type: "EMBEDDING",
              name: `google.${method === "embedContent" ? "embed_content" : "batch_embed_contents"}`,
              embedding_model: stripModels(self?.model ?? "embedding-001"),
            }),
          }),
        );
      }
    }
    return true;
  }
}
