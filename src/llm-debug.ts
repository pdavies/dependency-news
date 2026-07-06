import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from 'openai/resources/chat/completions';
import type { DebugLogger } from './debug-logger.js';

/**
 * LLM-specific view over a general {@link DebugLogger}. The summarizer swallows
 * per-chunk extraction failures (Promise.allSettled discards rejection reasons)
 * and only surfaces a count via SummaryCoverage — hence the opaque
 * "⚠ Partial summary: 2 of 3 parts failed" notice. When a logger is wired in,
 * every prompt, raw response, and error is recorded so the cause of a partial
 * summary can be recovered after the fact.
 *
 * This is the "particular case" of debug logging: it owns the ChatCompletion
 * formatting but emits ordinary entries on the shared `'llm'` channel, so LLM
 * output sits alongside GitHub and internal-logic output in one file.
 */
export interface LlmDebugLogger {
  /** Records an outgoing request: full prompt and the params that shaped it */
  request(label: string, attempt: number, params: ChatCompletionCreateParamsNonStreaming): void;
  /** Records a raw response: full content, token usage, and finish reason */
  response(label: string, response: ChatCompletion): void;
  /** Records an error with its full message and stack */
  error(label: string, error: unknown): void;
  /** Records a freeform event (a retry, a fallback, a per-package outcome) */
  event(label: string, message: string): void;
}

/** Channel name used for all LLM entries in the shared debug log */
export const LLM_CHANNEL = 'llm';

function promptText(params: ChatCompletionCreateParamsNonStreaming): string {
  return params.messages
    .map(message => {
      const content =
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      return `[${message.role}]\n${content}`;
    })
    .join('\n\n');
}

/**
 * Wraps a general logger to produce LLM-shaped entries. Returns `undefined`
 * when no underlying logger is present, so callers can keep using `?.` and pay
 * nothing (no prompt/response strings built) when debugging is off.
 */
export function createLlmDebugLogger(logger: DebugLogger): LlmDebugLogger;
export function createLlmDebugLogger(logger: undefined): undefined;
export function createLlmDebugLogger(logger: DebugLogger | undefined): LlmDebugLogger | undefined;
export function createLlmDebugLogger(logger: DebugLogger | undefined): LlmDebugLogger | undefined {
  if (!logger) return undefined;
  const sink = logger.scope(LLM_CHANNEL);

  return {
    request(label, attempt, params) {
      const format = params.response_format?.type ?? 'none';
      const temperature = params.temperature === undefined ? 'omitted' : String(params.temperature);
      const attemptNote = attempt > 1 ? ` (attempt ${attempt})` : '';
      sink.log(
        label,
        `→ request${attemptNote}  model=${params.model} max_completion_tokens=${params.max_completion_tokens} ` +
          `response_format=${format} temperature=${temperature}`,
        `--- prompt ---\n${promptText(params)}\n--- end prompt ---`
      );
    },

    response(label, response) {
      const content = response.choices?.[0]?.message?.content ?? '';
      const finishReason = response.choices?.[0]?.finish_reason ?? 'unknown';
      const usage = response.usage
        ? `${response.usage.prompt_tokens ?? 0} in, ${response.usage.completion_tokens ?? 0} out`
        : 'unknown';
      sink.log(
        label,
        `← response  tokens: ${usage}, finish_reason: ${finishReason}`,
        `--- content ---\n${content}\n--- end content ---`
      );
    },

    error(label, error) {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      sink.log(label, '✗ error', detail);
    },

    event(label, message) {
      sink.log(label, message);
    },
  };
}
