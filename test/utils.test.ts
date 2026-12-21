import { describe, expect, it } from "vitest";
import { extractContentFromResponse, extractTokensFromResponse, truncateContent } from "../src/index.js";

describe("extractTokensFromResponse", () => {
  it.each([
    ["openai", { usage: { prompt_tokens: 3, completion_tokens: 4 } }, [3, 4]],
    ["anthropic", { usage: { input_tokens: 5, output_tokens: 6 } }, [5, 6]],
    ["langchain usage_metadata", { usage_metadata: { input_tokens: 1, output_tokens: 2 } }, [1, 2]],
    ["langchain tokenUsage", { response_metadata: { tokenUsage: { promptTokens: 8, completionTokens: 9 } } }, [8, 9]],
    ["langchain token_usage", { response_metadata: { token_usage: { prompt_tokens: 2, completion_tokens: 1 } } }, [2, 1]],
    ["gemini (@google/genai)", { usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 12 } }, [11, 12]],
    ["gemini (@google/generative-ai)", { response: { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } }, [1, 1]],
    ["camelCase", { usage: { inputTokens: 2, outputTokens: 3 } }, [2, 3]],
    ["nothing", { foo: 1 }, [0, 0]],
    ["string", "hi", [0, 0]],
    ["null", null, [0, 0]],
  ])("%s", (_label, input, expected) => {
    expect(extractTokensFromResponse(input)).toEqual(expected);
  });
});

describe("extractContentFromResponse", () => {
  it.each([
    ["string", "x", "x"],
    ["openai chat", { choices: [{ message: { content: "a" } }] }, "a"],
    ["openai legacy", { choices: [{ text: "b" }] }, "b"],
    ["anthropic", { content: [{ type: "text", text: "c" }, { type: "tool_use" }, { type: "text", text: "d" }] }, "cd"],
    ["langchain", { content: "e" }, "e"],
    ["responses api", { output_text: "f" }, "f"],
    ["gemini getter", { text: "g" }, "g"],
    ["gemini legacy", { response: { text: () => "h" } }, "h"],
    ["llamaindex", { message: { content: "i" } }, "i"],
  ])("%s", (_label, input, expected) => {
    expect(extractContentFromResponse(input)).toBe(expected);
  });
});

describe("truncateContent", () => {
  it("serializes and truncates", () => {
    expect(truncateContent(null, 10)).toBeNull();
    expect(truncateContent({ a: 1 }, 100)).toBe('{"a":1}');
    expect(truncateContent("abcdef", 3)).toBe("abc... [truncated 3 chars]");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(truncateContent(circular, 100)).toBe("[object Object]");
    expect(truncateContent({ n: 10n }, 100)).toBe('{"n":"10"}');
  });
});
