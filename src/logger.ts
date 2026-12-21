/**
 * Tiny logger. Set GENAI_TELEMETRY_LOG_LEVEL=debug|info|warn|error|silent
 * (default "warn"), or replace it with setLogger() to route messages into
 * your own logger (pino, winston, console, ...).
 */
export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 } as const;
type Level = keyof typeof LEVELS;

function threshold(): number {
  const raw = (process.env.GENAI_TELEMETRY_LOG_LEVEL ?? "warn").toLowerCase() as Level;
  return LEVELS[raw] ?? LEVELS.warn;
}

const defaultLogger: Logger = {
  debug: (m) => threshold() <= LEVELS.debug && console.debug(`[genai-telemetry] ${m}`),
  info: (m) => threshold() <= LEVELS.info && console.info(`[genai-telemetry] ${m}`),
  warn: (m) => threshold() <= LEVELS.warn && console.warn(`[genai-telemetry] ${m}`),
  error: (m) => threshold() <= LEVELS.error && console.error(`[genai-telemetry] ${m}`),
} as Logger;

let active: Logger = defaultLogger;

export const logger: Logger = {
  debug: (m) => active.debug(m),
  info: (m) => active.info(m),
  warn: (m) => active.warn(m),
  error: (m) => active.error(m),
};

/** Route the SDK's log messages to your own logger. Pass nothing to restore the default. */
export function setLogger(custom?: Logger): void {
  active = custom ?? defaultLogger;
}
