import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { createFileDebugLogger } from './debug-logger.js';
import type { DebugLogger, DebugEntry } from './debug-logger.js';
import { createLlmDebugLogger } from './llm-debug.js';
import { summarizeChangelog, resetTokenUsage } from './llm-summarizer.js';
import type { CreateChatCompletion } from './llm-summarizer.js';
import type { PackageWithChangelog } from './types.js';

function makePackage(overrides: Partial<PackageWithChangelog> = {}): PackageWithChangelog {
  return {
    name: 'left-pad',
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    changelog: '## v2.0.0\n- Removed the legacy API\n- Added a --json flag',
    ...overrides,
  };
}

/** In-memory general logger that records every entry for assertions */
function makeRecordingLogger() {
  const entries: DebugEntry[] = [];
  const logger: DebugLogger = {
    log: entry => entries.push(entry),
    scope: channel => ({
      log: (label, message, detail) => entries.push({ channel, label, message, detail }),
    }),
  };
  return { logger, entries };
}

describe('createLlmDebugLogger', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dep-news-llm-debug-'));
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('returns undefined when no underlying logger is provided', () => {
    expect(createLlmDebugLogger(undefined)).toBeUndefined();
  });

  it('emits LLM entries on the shared "llm" channel', () => {
    const { logger, entries } = makeRecordingLogger();
    const llm = createLlmDebugLogger(logger)!;

    llm.request('left-pad extract 1/1', 1, {
      model: 'test-model',
      max_completion_tokens: 1500,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'system instructions' },
        { role: 'user', content: 'PROMPT BODY about left-pad' },
      ],
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].channel).toBe('llm');
    expect(entries[0].label).toBe('left-pad extract 1/1');
    expect(entries[0].message).toContain('response_format=json_object');
    expect(entries[0].detail).toContain('PROMPT BODY about left-pad');
    expect(entries[0].detail).toContain('system instructions');
  });

  it('writes full prompts, responses, finish reasons, and errors to a file', () => {
    const file = join(dir, 'debug.log');
    const llm = createLlmDebugLogger(createFileDebugLogger(file))!;

    llm.response('left-pad extract 1/1', {
      choices: [{ message: { content: '{"changes":[]}' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    } as unknown as ChatCompletion);
    llm.error('left-pad extract 1/1', new Error('boom from API'));

    const contents = readFileSync(file, 'utf-8');
    expect(contents).toContain('{"changes":[]}');
    // finish_reason exposes truncation, a common cause of unparseable JSON
    expect(contents).toContain('finish_reason: length');
    expect(contents).toContain('boom from API');
  });
});

describe('summarizeChangelog debug wiring', () => {
  beforeEach(() => {
    resetTokenUsage();
  });

  it('records the prompt and response of a successful call on the llm channel', async () => {
    const create: CreateChatCompletion = async () =>
      ({
        choices: [{ message: { content: JSON.stringify({ changes: [] }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }) as unknown as ChatCompletion;
    const { logger, entries } = makeRecordingLogger();

    await summarizeChangelog(makePackage(), 'key', 'test-model', { createCompletion: create, debug: logger });

    expect(entries.every(e => e.channel === 'llm')).toBe(true);
    const request = entries.find(e => e.message.startsWith('→ request'));
    expect(request?.label).toContain('left-pad extract');
    expect(request?.detail).toContain('left-pad');
    expect(entries.some(e => e.message.startsWith('← response'))).toBe(true);
  });

  it('records the error behind a failed extraction chunk', async () => {
    const create: CreateChatCompletion = async () => {
      throw new Error('rate limited by the API');
    };
    const { logger, entries } = makeRecordingLogger();

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
      debug: logger,
    });

    // The chunk failure surfaces as an opaque error to the user...
    expect(result.error).toContain('rate limited by the API');
    // ...but the debug logger captured the underlying cause.
    expect(entries.some(e => e.message === '✗ error' && e.detail?.includes('rate limited by the API'))).toBe(true);
  });
});
