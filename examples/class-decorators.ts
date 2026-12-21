/**
 * The trace* wrappers also work as TypeScript 5 method decorators.
 *
 *   npx tsx examples/class-decorators.ts
 */
import Anthropic from "@anthropic-ai/sdk";
import { setupTelemetry, shutdownTelemetry, traceAgent, traceLlm, traceTool } from "genai-telemetry";

setupTelemetry({ workflowName: "support-bot", exporter: "console" });

class SupportAgent {
  private client = new Anthropic();

  @traceTool("lookup_order")
  async lookupOrder(orderId: string) {
    return { orderId, status: "shipped" };
  }

  @traceLlm({ modelName: "claude-sonnet-5-5", modelProvider: "anthropic", extractContent: true })
  async reply(prompt: string) {
    return this.client.messages.create({
      model: "claude-sonnet-5-5",
      max_tokens: 300,
      messages: [{ role: "user", content: prompt }],
    }) as unknown as string; // extractContent turns the full response into its text
  }

  @traceAgent({ agentName: "support", agentType: "tool-calling" })
  async handle(message: string) {
    const order = await this.lookupOrder("A-1001");
    return this.reply(`Customer asked: ${message}\nOrder: ${JSON.stringify(order)}\nWrite a short reply.`);
  }
}

console.log(await new SupportAgent().handle("Where is my order?"));
await shutdownTelemetry();
