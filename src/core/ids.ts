import { randomUUID } from "node:crypto";

/** 32-character hex id (same shape as Python's `uuid.uuid4().hex`). */
export function newTraceId(): string {
  return randomUUID().replace(/-/g, "");
}

/** 16-character hex id (same shape as Python's `uuid.uuid4().hex[:16]`). */
export function newSpanId(): string {
  return newTraceId().slice(0, 16);
}

/** Milliseconds rounded to 2 decimals, like `round(x * 1000, 2)` in the Python SDK. */
export function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Error class name, like Python's `type(e).__name__`. Many SDK errors keep the
 * generic `name` "Error" but have a specific class (AuthenticationError,
 * RateLimitError, ...), so the class name wins unless `name` was customized.
 */
export function errorName(e: unknown): string {
  if (e && typeof e === "object") {
    const name = (e as Error).name;
    if (typeof name === "string" && name && name !== "Error") return name;
    const ctor = (e as object).constructor?.name;
    if (ctor && ctor !== "Object") return ctor;
    if (typeof name === "string" && name) return name;
  }
  return typeof e;
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

export function isThenable<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}
