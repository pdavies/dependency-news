import { appendFileSync } from 'fs';

/**
 * One recorded line of diagnostic output, from any subsystem.
 *
 * `channel` names the subsystem (e.g. 'llm', 'github', 'changelog') so a single
 * log file can interleave entries from everywhere yet stay filterable. `label`
 * is optional per-entry context (a package name, a request target). `detail`
 * holds an optional multi-line block (a full prompt, a response body, a stack
 * trace) rendered verbatim beneath the entry.
 */
export interface DebugEntry {
  channel: string;
  label?: string;
  message: string;
  detail?: string;
}

/**
 * General, subsystem-agnostic diagnostic sink. Anything that wants to record
 * what it did — LLM calls, GitHub requests, internal branching decisions —
 * writes through this. Specialized loggers (see `llm-debug.ts`) layer their own
 * formatting on top by calling `scope(...)` and emitting general entries.
 *
 * All methods must be failure-tolerant: logging must never break a run.
 */
export interface DebugLogger {
  /** Records a single entry. */
  log(entry: DebugEntry): void;
  /**
   * Returns a logger bound to `channel`, so a subsystem doesn't repeat its own
   * name on every call.
   */
  scope(channel: string): ScopedDebugLogger;
}

/** A {@link DebugLogger} with its channel fixed. */
export interface ScopedDebugLogger {
  /** Records an entry on the bound channel. `label` may be '' when there is no useful context. */
  log(label: string, message: string, detail?: string): void;
}

function timestamp(): string {
  return new Date().toISOString();
}

function render(entry: DebugEntry): string {
  const where = entry.label ? `${entry.channel}/${entry.label}` : entry.channel;
  const head = `[${timestamp()}] ${where}  ${entry.message}`;
  return entry.detail ? `\n${head}\n${entry.detail}\n` : `\n${head}\n`;
}

/**
 * Creates a logger that appends human-readable, post-hoc-recoverable entries to
 * `filePath`. Each run appends a header and then its entries, so the file
 * accumulates a history of runs rather than overwriting the previous one.
 */
export function createFileDebugLogger(filePath: string): DebugLogger {
  const write = (block: string): void => {
    try {
      appendFileSync(filePath, block, 'utf-8');
    } catch {
      // Never let a logging failure break a run.
    }
  };

  try {
    write(render({ channel: 'debug-logger', message: 'Logger initialized' }));
  } catch {
    // If we can't even open the file, every later write will no-op too.
  }

  const logger: DebugLogger = {
    log(entry) {
      write(render(entry));
    },
    scope(channel) {
      return {
        log: (label, message, detail) => write(render({ channel, label, message, detail })),
      };
    },
  };
  return logger;
}
