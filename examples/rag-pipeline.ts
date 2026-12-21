/**
 * Manual tracing of a small RAG pipeline with the trace* wrappers.
 * Runs offline: the "LLM" and "vector store" are fakes, spans go to the console.
 *
 *   npx tsx examples/rag-pipeline.ts
 */
import {
  getCurrentTraceId,
  score,
  setupTelemetry,
  shutdownTelemetry,
  traceChain,
  traceContext,
  traceEmbedding,
  traceLlm,
  traceRetrieval,
} from "genai-telemetry";

setupTelemetry({ workflowName: "rag-demo", exporter: "console", captureContent: true, environment: "dev" });

const embed = traceEmbedding({ model: "text-embedding-3-small", name: "embed-question" })(async (text: string) => ({
  data: [{ embedding: Array.from({ length: 8 }, (_, i) => (text.length * (i + 1)) % 7) }],
  usage: { prompt_tokens: text.split(" ").length, total_tokens: text.split(" ").length },
}));

const search = traceRetrieval({ vectorStore: "in-memory", embeddingModel: "text-embedding-3-small", name: "search-docs" })(
  async (_vector: number[]) => ["Splunk HEC listens on port 8088.", "HEC tokens are created in Settings > Data inputs."],
);

// Return the FULL response object so token counts are captured.
const generate = traceLlm({ modelName: "gpt-4o-mini", modelProvider: "openai", promptName: "rag-answer", promptVersion: 2, name: "generate-answer" })(
  async (question: string, context: string[]) => ({
    choices: [{ message: { content: `Based on ${context.length} docs: use port 8088 for "${question}".` } }],
    usage: { prompt_tokens: 120, completion_tokens: 18 },
  }),
);

const answer = traceChain("rag-answer")(async (question: string) => {
  const { data } = await embed(question);
  const docs = await search(data[0]!.embedding);
  const res = await generate(question, docs);
  return res.choices[0]!.message.content;
});

await traceContext({ session_id: "chat-42", user_id: "user-7", tags: ["demo"] }, async () => {
  console.log(await answer("Which port does HEC use?"));
  // Attach an eval score or user feedback to this trace.
  await score("helpfulness", 0.9, { comment: "clear answer", traceId: getCurrentTraceId()! });
});

await shutdownTelemetry();
