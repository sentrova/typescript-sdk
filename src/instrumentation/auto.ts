/**
 * Auto-instrumentation for GenAI Telemetry.
 *
 * Patches popular LLM frameworks so their calls are traced with no code
 * changes. Call `await autoInstrument()` once after setupTelemetry().
 *
 * Supported frameworks:
 * - "openai"     - OpenAI Node SDK
 * - "anthropic"  - Anthropic Node SDK
 * - "google"     - @google/genai and @google/generative-ai
 * - "langchain"  - LangChain.js (@langchain/core, langchain)
 * - "llamaindex" - LlamaIndex.TS (@llamaindex/core)
 *
 * @example
 * setupTelemetry({ workflowName: "my-app", exporter: "splunk",
 *   splunkUrl: "http://splunk:8088", splunkToken: "token" });
 * await autoInstrument();
 *
 * const client = new OpenAI();
 * await client.chat.completions.create({...});   // traced automatically
 */
import { logger } from "../logger.js";
import { AnthropicInstrumentor } from "./anthropic.js";
import type { BaseInstrumentor, ModuleOverrides } from "./base.js";
import { GoogleAIInstrumentor } from "./google.js";
import { LangChainInstrumentor } from "./langchain.js";
import { LlamaIndexInstrumentor } from "./llamaindex.js";
import { OpenAIInstrumentor } from "./openai.js";

export type FrameworkName = "openai" | "anthropic" | "google" | "langchain" | "llamaindex";

/** Registry of all available instrumentors. */
const INSTRUMENTORS: Record<FrameworkName, new () => BaseInstrumentor> = {
  openai: OpenAIInstrumentor,
  anthropic: AnthropicInstrumentor,
  langchain: LangChainInstrumentor,
  llamaindex: LlamaIndexInstrumentor,
  google: GoogleAIInstrumentor,
};

const active = new Map<FrameworkName, BaseInstrumentor>();

export interface AutoInstrumentOptions {
  /** Frameworks to instrument. Default: all of them. */
  frameworks?: Array<FrameworkName | string>;
  /** Frameworks to leave alone. */
  exclude?: Array<FrameworkName | string>;
  /**
   * Module objects to patch in addition to the ones found automatically,
   * keyed by package id. Rarely needed (bundled apps, unusual setups).
   *
   * @example
   * import OpenAI from "openai";
   * await autoInstrument({ modules: { openai: OpenAI } });
   */
  modules?: ModuleOverrides;
}

/**
 * Automatically instrument LLM frameworks for tracing.
 *
 * - Call after setupTelemetry(). Calls made before setupTelemetry() (or after
 *   it is torn down) are passed straight through, untraced.
 * - Idempotent: calling it again is safe.
 * - Frameworks that aren't installed are skipped (reported as false).
 *
 * @returns map of framework name -> whether instrumentation is active.
 */
export async function autoInstrument(options: AutoInstrumentOptions = {}): Promise<Record<string, boolean>> {
  const wanted = new Set<string>(
    options.frameworks ? options.frameworks.map((f) => f.toLowerCase()) : Object.keys(INSTRUMENTORS),
  );
  for (const e of options.exclude ?? []) wanted.delete(e.toLowerCase());

  const results: Record<string, boolean> = {};
  for (const [name, Cls] of Object.entries(INSTRUMENTORS) as Array<[FrameworkName, new () => BaseInstrumentor]>) {
    if (!wanted.has(name)) continue;
    const existing = active.get(name);
    if (existing?.isInstrumented) {
      results[name] = true;
      continue;
    }
    const instrumentor = new Cls();
    const ok = await instrumentor.instrument(options.modules);
    results[name] = ok;
    if (ok) active.set(name, instrumentor);
  }
  for (const f of wanted) {
    if (!(f in INSTRUMENTORS)) logger.warn(`Unknown framework "${f}" (known: ${Object.keys(INSTRUMENTORS).join(", ")})`);
  }

  const ok = Object.keys(results).filter((k) => results[k]);
  const notOk = Object.keys(results).filter((k) => !results[k]);
  if (ok.length) logger.info(`Auto-instrumented: ${ok.join(", ")}`);
  if (notOk.length) logger.debug(`Not instrumented (not installed or failed): ${notOk.join(", ")}`);
  return results;
}

/**
 * Remove auto-instrumentation from frameworks (all of them by default).
 * @returns map of framework name -> whether uninstrumentation succeeded.
 */
export function uninstrument(frameworks?: Array<FrameworkName | string>): Record<string, boolean> {
  const wanted = frameworks ? new Set(frameworks.map((f) => f.toLowerCase())) : null;
  const results: Record<string, boolean> = {};
  for (const [name, inst] of [...active.entries()]) {
    if (wanted && !wanted.has(name)) continue;
    const ok = inst.uninstrument();
    results[name] = ok;
    if (ok) active.delete(name);
  }
  if (Object.keys(results).length) logger.info(`Uninstrumented: ${Object.keys(results).join(", ")}`);
  return results;
}

/** Frameworks that are currently instrumented. */
export function getInstrumentedFrameworks(): string[] {
  return [...active.entries()].filter(([, i]) => i.isInstrumented).map(([n]) => n);
}

/** True if a specific framework is currently instrumented. */
export function isInstrumented(framework: string): boolean {
  return active.get(framework.toLowerCase() as FrameworkName)?.isInstrumented ?? false;
}

// Convenience aliases
export const instrument = autoInstrument;
export const instrumentAll = autoInstrument;
