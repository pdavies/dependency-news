import { describe, it, expect, beforeEach } from 'vitest';
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';
import {
  summarizeChangelog,
  summarizeChangelogs,
  getSemverType,
  getTokenUsage,
  resetTokenUsage,
} from './llm-summarizer.js';
import type { CreateChatCompletion } from './llm-summarizer.js';
import type { PackageWithChangelog } from './types.js';

function fakeResponse(payload: unknown): ChatCompletion {
  return {
    choices: [
      {
        message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  } as unknown as ChatCompletion;
}

type Handler = (params: ChatCompletionCreateParamsNonStreaming) => ChatCompletion;

/**
 * Fake LLM transport: applies handlers in order (last one repeats), recording calls
 */
function makeFakeClient(...handlers: Handler[]) {
  const calls: ChatCompletionCreateParamsNonStreaming[] = [];
  const create: CreateChatCompletion = async params => {
    calls.push(params);
    const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    return handler(params);
  };
  return { create, calls };
}

function userPrompt(params: ChatCompletionCreateParamsNonStreaming): string {
  const message = params.messages.find(m => m.role === 'user');
  return typeof message?.content === 'string' ? message.content : '';
}

function makePackage(overrides: Partial<PackageWithChangelog> = {}): PackageWithChangelog {
  return {
    name: 'left-pad',
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    changelog: '## v2.0.0\n- Removed the legacy API\n- Added a --json flag',
    ...overrides,
  };
}

const BREAKING_ITEM = {
  description: 'Removed the legacy API',
  category: 'breaking',
  importance: 'high',
  version: '2.0.0',
};

const FEATURE_ITEM = {
  description: 'Added a --json flag',
  category: 'feature',
  importance: 'medium',
  version: '2.0.0',
};

describe('getSemverType', () => {
  it('classifies version jumps', () => {
    expect(getSemverType('1.0.0', '2.0.0')).toBe('major');
    expect(getSemverType('1.0.0', '1.1.0')).toBe('minor');
    expect(getSemverType('1.0.0', '1.0.1')).toBe('patch');
    expect(getSemverType('^1.2.0', '1.3.0')).toBe('minor');
    expect(getSemverType('garbage', '1.0.0')).toBe('unknown');
  });
});

describe('summarizeChangelog', () => {
  beforeEach(() => {
    resetTokenUsage();
  });

  it('returns an error when there is no changelog', async () => {
    const result = await summarizeChangelog(makePackage({ changelog: null }), 'key', 'model');
    expect(result.error).toBe('No changelog available');
    expect(result.changes).toBeNull();
  });

  it('returns an error when no API key or client is provided', async () => {
    const result = await summarizeChangelog(makePackage(), '', 'model');
    expect(result.error).toBe('OpenAI API key not provided');
  });

  it('summarizes a small changelog in a single structured call', async () => {
    const { create, calls } = makeFakeClient(() =>
      fakeResponse({ changes: [FEATURE_ITEM, BREAKING_ITEM] })
    );

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });

    expect(result.error).toBeUndefined();
    expect(result.semverType).toBe('major');
    expect(calls).toHaveLength(1);

    // Structured outputs requested with the strict schema
    const responseFormat = calls[0].response_format;
    expect(responseFormat?.type).toBe('json_schema');
    expect(calls[0].temperature).toBe(0);
    // Newer OpenAI models reject max_tokens; max_completion_tokens is sent unconditionally
    expect(calls[0].max_completion_tokens).toBeGreaterThan(0);
    expect(calls[0].max_tokens).toBeUndefined();
    expect(userPrompt(calls[0])).toContain('left-pad');
    expect(userPrompt(calls[0])).toContain('Removed the legacy API');

    // Items are sorted by severity in both structured and text outputs
    expect(result.changes?.map(c => c.category)).toEqual(['breaking', 'feature']);
    expect(result.summary).toContain('[BREAKING] Removed the legacy API');
  });

  it('extracts per chunk and reduces by merging paraphrased candidates', async () => {
    const changelog = [
      `## v3.0.0\nchunk-a-marker ${'aaaa '.repeat(1200)}`,
      '---',
      `## v2.5.0\nchunk-b-marker ${'bbbb '.repeat(1200)}`,
    ].join('\n\n');

    const esmA = { description: 'Now ships as ESM only', category: 'breaking', importance: 'high', version: '3.0.0' };
    const esmB = { description: 'Migrated from CommonJS to ES modules', category: 'breaking', importance: 'high', version: '3.0.0' };

    const { create, calls } = makeFakeClient(params => {
      const prompt = userPrompt(params);
      if (prompt.includes('[candidate-changes]')) {
        // Reduce returns an id-only plan, never rewritten item text
        return fakeResponse({ merges: [{ ids: [0, 1], keep: 0 }], drop: [] });
      }
      return fakeResponse({ changes: [prompt.includes('chunk-a-marker') ? esmA : esmB] });
    });

    const result = await summarizeChangelog(
      makePackage({ currentVersion: '2.4.0', latestVersion: '3.0.0', changelog }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    // Two extraction calls (one per chunk) plus one reduce call
    expect(calls).toHaveLength(3);
    const reduceCall = calls[2];
    expect(userPrompt(reduceCall)).toContain('[candidate-changes]');
    expect(reduceCall.response_format?.type).toBe('json_schema');
    // Candidates are presented with ids for the model to reference
    expect(userPrompt(reduceCall)).toContain('"id": 0');
    expect(userPrompt(reduceCall)).toContain(esmA.description);

    // The two paraphrases collapse to the kept candidate
    expect(result.changes).toHaveLength(1);
    expect(result.changes?.[0].description).toBe('Now ships as ESM only');
    expect(result.changes?.[0].category).toBe('breaking');
  });

  it('deterministically drops fixes for problems introduced within the range', async () => {
    // The chalk 5.3.0→5.6.2 case: the model reports the vulnerability fix and
    // transcribes where it was introduced; the elision happens in code, not
    // in the model's judgment
    const { create } = makeFakeClient(() =>
      fakeResponse({
        changes: [
          {
            description: 'Fix a vulnerability in chalk 5.6.1',
            category: 'security',
            importance: 'high',
            version: '5.6.2',
            introduced: '5.6.1',
          },
          {
            description: 'Added a new template literal API',
            category: 'feature',
            importance: 'medium',
            version: '5.4.0',
            introduced: null,
          },
        ],
      })
    );

    const result = await summarizeChangelog(
      makePackage({ name: 'chalk', currentVersion: '5.3.0', latestVersion: '5.6.2', changelog: '## v5.6.2\n- fixes' }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    expect(result.error).toBeUndefined();
    expect(result.changes?.map(c => c.description)).toEqual(['Added a new template literal API']);
  });

  it('keeps net-change reasoning in the reduce prompt, not the extraction prompt', async () => {
    // Separation of concerns: extraction lists every change; the reduce stage
    // is the only place that reasons about what nets to nothing over the range.
    const changelog = [
      `## v3.0.0\n${'aaaa '.repeat(1200)}`,
      '---',
      `## v2.5.0\n${'bbbb '.repeat(1200)}`,
    ].join('\n\n');

    const { create, calls } = makeFakeClient(params => {
      if (userPrompt(params).includes('[candidate-changes]')) {
        return fakeResponse({ merges: [], drop: [] });
      }
      return fakeResponse({ changes: [FEATURE_ITEM] });
    });

    await summarizeChangelog(
      makePackage({ currentVersion: '2.4.0', latestVersion: '3.0.0', changelog }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    const extractionCalls = calls.filter(c => !userPrompt(c).includes('[candidate-changes]'));
    const reduceCalls = calls.filter(c => userPrompt(c).includes('[candidate-changes]'));
    expect(extractionCalls.length).toBeGreaterThan(0);
    expect(reduceCalls.length).toBeGreaterThan(0);

    for (const call of extractionCalls) {
      const prompt = userPrompt(call);
      expect(prompt).toContain('List every user-facing change');
      expect(prompt).not.toContain('net effect');
      expect(prompt).not.toContain('undone within');
    }

    for (const call of reduceCalls) {
      const prompt = userPrompt(call);
      expect(prompt).toContain('net effect of moving from 2.4.0 to 3.0.0');
      expect(prompt).toContain('undone within this range');
    }
  });

  it('only processes the newest chunks when maxLookback is set', async () => {
    const changelog = [
      `## v3.0.0\nnewest release notes ${'aaaa '.repeat(1200)}`,
      '---',
      `## v2.5.0\noldest release notes ${'bbbb '.repeat(1200)}`,
    ].join('\n\n');

    const { create, calls } = makeFakeClient(() => fakeResponse({ changes: [FEATURE_ITEM] }));

    await summarizeChangelog(
      makePackage({ currentVersion: '2.4.0', latestVersion: '3.0.0', changelog }),
      'key',
      'test-model',
      { createCompletion: create, maxLookback: 1 }
    );

    // One extraction call for the newest chunk only; the oldest chunk is dropped
    const extractionCalls = calls.filter(c => !userPrompt(c).includes('[candidate-changes]'));
    expect(extractionCalls).toHaveLength(1);
    expect(userPrompt(extractionCalls[0])).toContain('newest release notes');
    expect(userPrompt(extractionCalls[0])).not.toContain('oldest release notes');
  });

  it('reports the lookback boundary in coverage when clamped', async () => {
    const changelog = [
      `## v3.0.0\n${'aaaa '.repeat(1200)}`,
      '---',
      `## v2.5.0\n${'bbbb '.repeat(1200)}`,
    ].join('\n\n');

    const { create } = makeFakeClient(() => fakeResponse({ changes: [FEATURE_ITEM] }));

    const result = await summarizeChangelog(
      makePackage({ currentVersion: '2.4.0', latestVersion: '3.0.0', changelog }),
      'key',
      'test-model',
      { createCompletion: create, maxLookback: 1 }
    );

    expect(result.coverage).toEqual({
      totalChunks: 1,
      failedChunks: 0,
      oldestVersionConsidered: '3.0.0',
      clampedByLookback: true,
    });
  });

  it('reports failed chunks in coverage while keeping the partial summary', async () => {
    const changelog = [
      `## v3.0.0\nnewest notes ${'aaaa '.repeat(1200)}`,
      '---',
      `## v2.5.0\noldest notes ${'bbbb '.repeat(1200)}`,
    ].join('\n\n');

    const { create } = makeFakeClient(params => {
      if (userPrompt(params).includes('oldest notes')) {
        throw new Error('boom');
      }
      return fakeResponse({ changes: [FEATURE_ITEM] });
    });

    const result = await summarizeChangelog(
      makePackage({ currentVersion: '2.4.0', latestVersion: '3.0.0', changelog }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    // The surviving chunk still yields a summary, and the failure is recorded
    expect(result.error).toBeUndefined();
    expect(result.changes).toHaveLength(1);
    expect(result.coverage).toEqual({
      totalChunks: 2,
      failedChunks: 1,
      oldestVersionConsidered: '2.5.0',
      clampedByLookback: false,
    });
  });

  it('reports full coverage for a clean single-chunk run', async () => {
    const { create } = makeFakeClient(() => fakeResponse({ changes: [FEATURE_ITEM] }));

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });

    expect(result.coverage).toEqual({
      totalChunks: 1,
      failedChunks: 0,
      oldestVersionConsidered: '2.0.0',
      clampedByLookback: false,
    });
  });

  it('reduces and hard-caps when extraction yields more items than the budget', async () => {
    const manyItems = Array.from({ length: 5 }, (_, i) => ({
      description: `Minor change number ${i}`,
      category: 'fix',
      importance: 'medium',
      version: null,
    }));
    const { create, calls } = makeFakeClient(params =>
      userPrompt(params).includes('[candidate-changes]')
        ? fakeResponse({ merges: [], drop: [] })
        : fakeResponse({ changes: manyItems })
    );

    // Patch upgrade with a tiny changelog → targetItems is 2
    const result = await summarizeChangelog(
      makePackage({ latestVersion: '1.0.1', changelog: '## v1.0.1\n- some small fixes' }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    expect(calls).toHaveLength(2); // extraction + reduce
    expect(result.changes).toHaveLength(2); // enforced in code even though the model returned 5
  });

  it('returns empty changes without a reduce call when nothing qualifies', async () => {
    const { create, calls } = makeFakeClient(() => fakeResponse({ changes: [] }));

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });

    expect(calls).toHaveLength(1);
    expect(result.changes).toEqual([]);
    expect(result.summary).toBeNull();
    expect(result.error).toBeUndefined();
  });

  it('drops temperature when the API rejects it', async () => {
    const { create, calls } = makeFakeClient(
      () => {
        throw new Error("Unsupported value: 'temperature' does not support 0 with this model");
      },
      () => fakeResponse({ changes: [FEATURE_ITEM] })
    );

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1].temperature).toBeUndefined();
    expect(result.error).toBeUndefined();
  });

  it('retries once when the model returns unparseable output', async () => {
    const { create, calls } = makeFakeClient(
      () => fakeResponse('Sure! Here is the summary you asked for.'),
      () => fakeResponse({ changes: [FEATURE_ITEM] })
    );

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });

    expect(calls).toHaveLength(2);
    expect(userPrompt(calls[1])).toContain('could not be parsed');
    expect(result.changes).toHaveLength(1);
  });

  it('reports an error when the model keeps returning invalid output', async () => {
    const { create } = makeFakeClient(() => fakeResponse('not json, ever'));

    const result = await summarizeChangelog(makePackage(), 'key', 'test-model', {
      createCompletion: create,
    });
    expect(result.error).toContain('LLM summarization failed');
    expect(result.changes).toBeNull();
  });

  it('aggregates token usage across calls', async () => {
    const { create } = makeFakeClient(params => {
      if (userPrompt(params).includes('[candidate-changes]')) {
        return fakeResponse({ merges: [], drop: [] });
      }
      return fakeResponse({
        changes: [
          FEATURE_ITEM,
          { ...FEATURE_ITEM, description: 'Added a --quiet flag' },
          { ...FEATURE_ITEM, description: 'Added a --verbose flag' },
        ],
      });
    });

    // Tiny patch changelog: extraction (3 items > target 2) then reduce → 2 calls
    await summarizeChangelog(
      makePackage({ latestVersion: '1.0.1', changelog: '## v1.0.1\n- fixes' }),
      'key',
      'test-model',
      { createCompletion: create }
    );

    expect(getTokenUsage()).toEqual({ promptTokens: 200, completionTokens: 100, totalTokens: 300 });
  });
});

describe('summarizeChangelogs', () => {
  beforeEach(() => {
    resetTokenUsage();
  });

  it('recovers every package when a compat fallback is discovered mid-flight', async () => {
    // Reproduces the concurrency race: all packages build their first request
    // (with temperature) before any rejection comes back. Every one of those
    // requests is rejected, and every one must retry — not just the first to
    // fail.
    const calls: ChatCompletionCreateParamsNonStreaming[] = [];
    const create: CreateChatCompletion = async params => {
      calls.push(params);
      if (params.temperature !== undefined) {
        throw new Error("Unsupported value: 'temperature' does not support 0 with this model");
      }
      return fakeResponse({ changes: [FEATURE_ITEM] });
    };

    const results = await summarizeChangelogs(
      [makePackage(), makePackage({ name: 'pkg-two' }), makePackage({ name: 'pkg-three' })],
      'key',
      'test-model',
      { createCompletion: create }
    );

    for (const result of results) {
      expect(result.error).toBeUndefined();
      expect(result.changes).toHaveLength(1);
    }
  });

  it('summarizes multiple packages and isolates per-package failures', async () => {
    const { create } = makeFakeClient(params => {
      if (userPrompt(params).includes('flaky-pkg')) {
        throw new Error('boom');
      }
      return fakeResponse({ changes: [FEATURE_ITEM] });
    });

    const results = await summarizeChangelogs(
      [
        makePackage(),
        makePackage({ name: 'flaky-pkg' }),
        makePackage({ name: 'no-changelog-pkg', changelog: null }),
      ],
      'key',
      'test-model',
      { createCompletion: create }
    );

    expect(results[0].changes).toHaveLength(1);
    expect(results[1].error).toContain('boom');
    expect(results[2].error).toBe('No changelog available');
  });
});
