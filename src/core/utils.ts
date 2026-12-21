/**
 * Utility functions for token and content extraction from LLM responses.
 *
 * Works with the response shapes of the Node SDKs: OpenAI (snake_case
 * `usage.prompt_tokens`), Anthropic (`usage.input_tokens`), LangChain.js
 * (`usage_metadata`, `response_metadata.tokenUsage`), Google Gemini
 * (`usageMetadata.promptTokenCount`) and plain objects.
 */

type AnyRecord = Record<string, any>;

function isObj(v: unknown): v is AnyRecord {
  return v !== null && typeof v === "object";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Extract input/output tokens from various LLM response formats.
 *
 * @returns `[inputTokens, outputTokens]`
 */
export function extractTokensFromResponse(response: unknown): [number, number] {
  if (!isObj(response)) return [0, 0];

  // LangChain AIMessage - usage_metadata first
  const um = response.usage_metadata;
  if (isObj(um) && ("input_tokens" in um || "output_tokens" in um)) {
    return [num(um.input_tokens), num(um.output_tokens)];
  }

  const usage = response.usage;
  if (isObj(usage)) {
    // OpenAI ChatCompletion / Completion
    if (usage.prompt_tokens !== undefined && usage.prompt_tokens !== null) {
      return [num(usage.prompt_tokens), num(usage.completion_tokens)];
    }
    // Anthropic Message (and OpenAI Responses API)
    if (usage.input_tokens !== undefined && usage.input_tokens !== null) {
      return [num(usage.input_tokens), num(usage.output_tokens)];
    }
    // camelCase variants
    if (usage.promptTokens !== undefined) {
      return [num(usage.promptTokens), num(usage.completionTokens)];
    }
    if (usage.inputTokens !== undefined) {
      return [num(usage.inputTokens), num(usage.outputTokens)];
    }
  }

  // Google Gemini: response.usageMetadata (or result.response.usageMetadata)
  const gm = isObj(response.usageMetadata)
    ? response.usageMetadata
    : isObj(response.response) && isObj(response.response.usageMetadata)
      ? response.response.usageMetadata
      : undefined;
  if (gm) {
    return [num(gm.promptTokenCount), num(gm.candidatesTokenCount)];
  }

  // LangChain response_metadata (alternative location)
  const rm = response.response_metadata;
  if (isObj(rm)) {
    const tu = rm.token_usage ?? rm.tokenUsage ?? rm.usage;
    if (isObj(tu)) {
      return [
        num(tu.prompt_tokens ?? tu.promptTokens ?? tu.input_tokens),
        num(tu.completion_tokens ?? tu.completionTokens ?? tu.output_tokens),
      ];
    }
  }

  return [0, 0];
}

/**
 * Extract text content from various LLM response formats.
 */
export function extractContentFromResponse(response: unknown, _modelProvider = "openai"): string {
  if (typeof response === "string") return response;
  if (!isObj(response)) return response === undefined || response === null ? "" : String(response);

  // LangChain AIMessage / simple content field
  if (typeof response.content === "string") return response.content;

  // OpenAI ChatCompletion / legacy Completion
  if (Array.isArray(response.choices) && response.choices.length) {
    const choice = response.choices[0];
    if (isObj(choice)) {
      if (isObj(choice.message) && "content" in choice.message) return choice.message.content ?? "";
      if ("text" in choice) return choice.text ?? "";
    }
  }

  // Anthropic Message - content is a list of blocks
  if (Array.isArray(response.content)) {
    return response.content
      .filter((b: unknown) => isObj(b) && typeof b.text === "string")
      .map((b: AnyRecord) => b.text)
      .join("");
  }

  // OpenAI Responses API
  if (typeof response.output_text === "string") return response.output_text;

  // Google Gemini (@google/genai: .text getter; @google/generative-ai: .response.text())
  try {
    if (typeof response.text === "string") return response.text;
    if (isObj(response.response) && typeof response.response.text === "function") {
      return String(response.response.text());
    }
  } catch {
    // .text() throws when the response was blocked
  }

  // LlamaIndex ChatResponse / CompletionResponse
  if (isObj(response.message) && typeof response.message.content === "string") {
    return response.message.content;
  }

  try {
    return JSON.stringify(response);
  } catch {
    return String(response);
  }
}
