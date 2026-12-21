/**
 * Fetch versioned prompts from the GenAI Observability Splunk app.
 *
 *   GENAI_SPLUNK_URL=https://splunk:8089 GENAI_SPLUNK_TOKEN=... npx tsx examples/prompts.ts
 */
import { getPrompt, setupPrompts } from "genai-telemetry";

setupPrompts({ verifySsl: false }); // reads GENAI_SPLUNK_URL / GENAI_SPLUNK_TOKEN

const prompt = await getPrompt("support-answer", {
  label: "production",
  // Used only if Splunk can't be reached and nothing is cached yet.
  fallback: "Answer the customer's question politely: {{question}}",
});

console.log(String(prompt), prompt.variables);
console.log(prompt.compile({ question: "How do I reset my password?" }));
