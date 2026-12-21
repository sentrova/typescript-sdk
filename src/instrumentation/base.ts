/**
 * Base class and helpers for all instrumentors.
 *
 * Node packages often ship two builds (CommonJS and ESM). An app that uses
 * `import OpenAI from "openai"` gets the ESM copy of the classes, one that
 * uses `require("openai")` gets the CJS copy, and they are different objects.
 * So each instrumentor loads *both* copies (and any module object you pass in
 * `modules`) and patches every one it finds. A wrapped method is marked, so a
 * build that re-exports the other one is never wrapped twice.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { logger } from "../logger.js";
import { errorMessage, errorName, isThenable, roundMs } from "../core/ids.js";
import { getTelemetryOrNull, type GenAITelemetry } from "../core/telemetry.js";

const WRAPPED = Symbol.for("genai-telemetry.wrapped");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyFn = (this: any, ...args: any[]) => any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyObj = Record<string, any>;

/** Map of module id -> module object, for apps that want to hand modules over explicitly. */
export type ModuleOverrides = Record<string, unknown>;

interface PatchRecord {
  target: AnyObj;
  method: string;
  original: AnyFn;
  wrapped: AnyFn;
  hadOwn: boolean;
}

const requireFromApp = (() => {
  try {
    return createRequire(join(process.cwd(), "noop.js"));
  } catch {
    return null;
  }
})();

// Set per output format by tsup ("cjs" / "esm"); undefined when running from source.
declare const __GT_FORMAT__: string | undefined;
const BUILD_FORMAT: string = typeof __GT_FORMAT__ !== "undefined" ? __GT_FORMAT__ : "source";

const requireFromHere: NodeRequire | null = (() => {
  try {
    // CJS build: the real __filename. ESM build: tsup shims it from import.meta.url.
    return typeof __filename === "string" ? createRequire(__filename) : null;
  } catch {
    return null;
  }
})();

// Kept as a function so bundlers leave the dynamic import alone.
const esmImport = (id: string): Promise<unknown> => import(id);

/** True if the app has already require()d this module (its CJS copy is loaded). */
function cjsAlreadyLoaded(id: string): boolean {
  for (const req of [requireFromApp, requireFromHere]) {
    try {
      if (req && req.cache[req.resolve(id)]) return true;
    } catch {
      /* not resolvable */
    }
  }
  return false;
}

export interface LoadOptions {
  /**
   * Load only one copy: the one matching how this package was loaded (an app
   * that `import`s genai-telemetry gets the ESM copy, one that `require`s it
   * gets the CJS copy), plus a CJS copy the app has already loaded. For
   * packages that complain when both copies are loaded (LlamaIndex).
   */
  single?: boolean;
}

/**
 * Load every copy of a module that is reachable: an explicit override, the
 * CommonJS build (resolved from the app's folder and from this package) and the
 * ESM build. Returns [] when the package is not installed.
 */
export async function loadModuleCopies(id: string, overrides?: ModuleOverrides, opts: LoadOptions = {}): Promise<AnyObj[]> {
  const found: AnyObj[] = [];
  const add = (m: unknown) => {
    if (m && (typeof m === "object" || typeof m === "function") && !found.includes(m as AnyObj)) found.push(m as AnyObj);
  };
  if (overrides && id in overrides) add(overrides[id]);
  if (opts.single) {
    if (found.length) return found;
    const useCjs = BUILD_FORMAT === "cjs" || cjsAlreadyLoaded(id);
    if (useCjs) {
      for (const req of [requireFromApp, requireFromHere]) {
        try {
          if (req) add(req(id));
          if (found.length) break;
        } catch {
          /* try next */
        }
      }
    }
    if (BUILD_FORMAT !== "cjs") {
      try {
        add(await esmImport(id));
      } catch {
        /* not installed */
      }
    }
    return found;
  }
  for (const req of [requireFromApp, requireFromHere]) {
    if (!req) continue;
    try {
      add(req(id));
    } catch {
      /* not installed / not resolvable from here */
    }
  }
  try {
    add(await esmImport(id));
  } catch {
    /* not installed / no ESM build */
  }
  return found;
}

/** Return `name` from a module, looking at the default export too. */
export function pick(mod: AnyObj, ...path: string[]): AnyObj | undefined {
  const roots = [mod, mod?.default, mod?.default?.default];
  for (const root of roots) {
    let cur: AnyObj | undefined = root;
    for (const key of path) cur = cur?.[key];
    if (cur) return cur;
  }
  return undefined;
}

/** Base class for framework-specific instrumentors. */
export abstract class BaseInstrumentor {
  /** Name of the framework being instrumented. */
  abstract readonly name: string;

  private patches: PatchRecord[] = [];
  private cleanups: Array<() => void> = [];
  private instrumented = false;

  /** Apply instrumentation. Return false if the framework is not installed. */
  protected abstract doInstrument(modules?: ModuleOverrides): Promise<boolean>;

  /**
   * Instrument the framework.
   * @returns true if instrumentation was applied, false otherwise.
   */
  async instrument(modules?: ModuleOverrides): Promise<boolean> {
    if (this.instrumented) {
      logger.debug(`${this.name} is already instrumented`);
      return true;
    }
    try {
      const ok = await this.doInstrument(modules);
      if (!ok) {
        this.restore();
        logger.debug(`${this.name} is not installed, skipping instrumentation`);
        return false;
      }
      this.instrumented = true;
      logger.info(`Successfully instrumented ${this.name} (${this.patches.length} methods)`);
      return true;
    } catch (e) {
      this.restore();
      logger.warn(`Failed to instrument ${this.name}: ${errorMessage(e)}`);
      return false;
    }
  }

  /** Remove instrumentation from the framework. */
  uninstrument(): boolean {
    if (!this.instrumented) {
      logger.debug(`${this.name} is not instrumented`);
      return true;
    }
    try {
      this.restore();
      this.instrumented = false;
      logger.info(`Successfully uninstrumented ${this.name}`);
      return true;
    } catch (e) {
      logger.warn(`Failed to uninstrument ${this.name}: ${errorMessage(e)}`);
      return false;
    }
  }

  /** True if the framework is currently instrumented. */
  get isInstrumented(): boolean {
    return this.instrumented;
  }

  /** Number of methods currently patched. */
  get patchCount(): number {
    return this.patches.length;
  }

  private restore(): void {
    for (const p of this.patches.reverse()) {
      if (p.target[p.method] !== p.wrapped) continue; // someone else re-patched; leave it
      if (p.hadOwn) p.target[p.method] = p.original;
      else delete p.target[p.method];
    }
    this.patches = [];
    for (const c of this.cleanups.splice(0)) {
      try {
        c();
      } catch {
        /* ignore */
      }
    }
  }

  /** Register something to undo on uninstrument() (e.g. removing an event listener). */
  protected onUninstrument(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  /**
   * Safely wrap a method. `factory` receives the original and returns the
   * replacement. Returns false if there is nothing to wrap or it is wrapped already.
   */
  protected wrapMethod(target: AnyObj | undefined, method: string, factory: (original: AnyFn) => AnyFn): boolean {
    if (!target) return false;
    const original = target[method];
    if (typeof original !== "function" || (original as unknown as Record<symbol, unknown>)[WRAPPED]) return false;
    const hadOwn = Object.prototype.hasOwnProperty.call(target, method);
    const wrapped = factory(original);
    Object.defineProperty(wrapped, WRAPPED, { value: true });
    Object.defineProperty(wrapped, "name", { value: original.name, configurable: true });
    try {
      target[method] = wrapped;
    } catch {
      return false; // frozen / read-only
    }
    if (target[method] !== wrapped) return false;
    this.patches.push({ target, method, original, wrapped, hadOwn });
    return true;
  }
}

export interface ObserveSpec {
  /** Span fields known before the call (span_type, name, model_name, ...). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  start: (self: any, args: any[]) => Record<string, unknown> & { span_type: string; name: string };
  /** Fields computed from the result (tokens, document count, ...). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  end?: (result: any, self: any, args: any[]) => Record<string, unknown>;
}

/**
 * Wrapper for a "leaf" call (an LLM request, an embedding, a retrieval):
 * time it and send one span when it finishes. The span becomes a child of
 * whatever span is running at the time of the call. The original return value
 * (including SDK promise subclasses such as OpenAI's APIPromise) is returned
 * untouched.
 */
export function observe(original: AnyFn, spec: ObserveSpec): AnyFn {
  return function (this: unknown, ...args: unknown[]) {
    const telemetry = getTelemetryOrNull();
    if (!telemetry) return original.apply(this, args);

    let fields: Record<string, unknown> & { span_type: string; name: string };
    try {
      fields = spec.start(this, args);
    } catch {
      return original.apply(this, args);
    }
    const self = this;
    const startTime = performance.now();

    const finish = (result: unknown, error: unknown, failed: boolean) => {
      const data: Record<string, unknown> & { span_type: string; name: string } = {
        ...fields,
        duration_ms: roundMs(performance.now() - startTime),
      };
      if (failed) {
        Object.assign(data, { status: "ERROR", is_error: 1, error_message: errorMessage(error), error_type: errorName(error) });
      } else if (spec.end) {
        try {
          Object.assign(data, spec.end(result, self, args));
        } catch {
          /* ignore */
        }
      }
      void telemetry.sendSpan(data);
    };

    let result: unknown;
    try {
      result = original.apply(this, args);
    } catch (e) {
      finish(undefined, e, true);
      throw e;
    }
    if (isThenable(result)) {
      result.then(
        (r) => finish(r, undefined, false),
        (e) => finish(undefined, e, true),
      );
      return result;
    }
    finish(result, undefined, false);
    return result;
  };
}

/**
 * Wrapper for a "parent" call (a chain, an agent, a query engine): run it in a
 * span so the LLM calls, retrievals and tools inside become its children. The
 * outermost one starts a new trace.
 */
export function inSpan(
  original: AnyFn,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  describe: (self: any, args: any[]) => { name: string; span_type: string; fields?: Record<string, unknown> },
): AnyFn {
  return function (this: unknown, ...args: unknown[]) {
    const telemetry: GenAITelemetry | null = getTelemetryOrNull();
    if (!telemetry) return original.apply(this, args);
    let d: ReturnType<typeof describe>;
    try {
      d = describe(this, args);
    } catch {
      return original.apply(this, args);
    }
    return telemetry.run(d.name, d.span_type, () => original.apply(this, args), { fields: d.fields });
  };
}
