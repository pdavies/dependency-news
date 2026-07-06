import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from 'openai/resources/chat/completions';
import { parse } from 'semver';
import { extractMinVersion } from './version-utils.js';
import { DEFAULT_MODEL } from './config.js';
import { cleanChangelog, splitIntoSections, chunkSections } from './changelog-preprocessor.js';
import type { ChangelogChunk } from './changelog-preprocessor.js';
import { computeSummaryBudget } from './summary-budget.js';
import {
  CHANGES_RESPONSE_SCHEMA,
  CHANGES_REDUCTION_SCHEMA,
  applyReductionPlan,
  coerceChangeItems,
  coerceReductionPlan,
  dropIntraRangeFixes,
  enforceItemBudget,
  renderChangeItemsText,
} from './structured-summary.js';
import type { ResponseSchema } from './structured-summary.js';
import { createLimiter } from './concurrency.js';
import type { Limiter } from './concurrency.js';
import type { DebugLogger } from './debug-logger.js';
import { createLlmDebugLogger } from './llm-debug.js';
import type { LlmDebugLogger } from './llm-debug.js';
import type {
  ChangeItem,
  PackageWithChangelog,
  PackageWithSummary,
  SemverType,
  SummaryCoverage,
  TokenUsage,
} from './types.js';

/**
 * Token usage tracker for aggregating usage across multiple LLM calls
 */
class TokenUsageTracker {
  private promptTokens = 0;
  private completionTokens = 0;
  private totalTokens = 0;

  /**
   * Records token usage from an LLM call
   */
  recordUsage(usage: TokenUsage | null | undefined): void {
    if (!usage) return;
    this.promptTokens += usage.promptTokens;
    this.completionTokens += usage.completionTokens;
    this.totalTokens += usage.totalTokens;
  }

  /**
   * Gets the aggregated token usage
   */
  getUsage(): TokenUsage {
    return {
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.totalTokens,
    };
  }

  /**
   * Resets the tracker
   */
  reset(): void {
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.totalTokens = 0;
  }
}

/**
 * Global token usage tracker instance
 */
const globalTokenTracker = new TokenUsageTracker();

/**
 * Gets the current aggregated token usage
 */
export function getTokenUsage(): TokenUsage {
  return globalTokenTracker.getUsage();
}

/**
 * Resets the global token usage tracker
 */
export function resetTokenUsage(): void {
  globalTokenTracker.reset();
}

/**
 * Determines semver type (major, minor, patch)
 */
export function getSemverType(currentVersion: string, latestVersion: string): SemverType {
  try {
    const currentMin = extractMinVersion(currentVersion);
    const current = parse(currentMin);
    const latest = parse(latestVersion);

    if (!current || !latest) {
      return 'unknown';
    }

    if (latest.major > current.major) return 'major';
    if (latest.minor > current.minor) return 'minor';
    if (latest.patch > current.patch) return 'patch';

    return 'patch'; // Default
  } catch {
    return 'unknown';
  }
}

/**
 * Minimal surface of the OpenAI chat completions API, injectable for tests
 */
export type CreateChatCompletion = (
  params: ChatCompletionCreateParamsNonStreaming
) => Promise<ChatCompletion>;

export interface SummarizerOptions {
  /** Override the LLM transport (used in tests) */
  createCompletion?: CreateChatCompletion;
  /** Max concurrent LLM calls across all packages */
  concurrency?: number;
  /**
   * Caps how much changelog history is processed per package, in chunks of
   * ~8k characters. When a package's changelog exceeds this, only the newest
   * chunks are summarized and the oldest are dropped.
   */
  maxLookback?: number;
  /**
   * Called with a package's name once its summarization settles (success or
   * failure). Used to drive live progress display; never affects results.
   */
  onProgress?: (name: string) => void;
  /**
   * Optional general diagnostic sink. When set, the summarizer records every
   * LLM prompt, raw response, and error (including the per-chunk extraction
   * failures behind a partial summary) on the logger's `'llm'` channel. Never
   * affects results.
   */
  debug?: DebugLogger;
}

/**
 * Tracks the one model quirk we tolerate at runtime: some reasoning models
 * reject `temperature: 0`. Set on first rejection and shared across the run so
 * the rest of the packages skip the parameter.
 *
 * IMPORTANT: this flag may only be used to build requests, never to decide
 * whether to retry. Calls run concurrently, so the requests built before the
 * first rejection comes back all get rejected too, and each must retry. Gating
 * the retry on "is the flag already set?" means only the first failure retries
 * and every other concurrent call throws (this once failed five of six
 * packages in a run); the retry is decided from what each attempt actually sent.
 */
interface CompatState {
  dropTemperature: boolean;
}

interface LlmContext {
  create: CreateChatCompletion;
  model: string;
  compat: CompatState;
  run: Limiter;
  debug?: LlmDebugLogger;
}

const EXTRACTION_MAX_TOKENS = 1500;
const DEFAULT_CONCURRENCY = 4;

/**
 * Extraction prompt: pure extraction of every user-facing change. The shape of
 * each item and the exclusion rules live in the schema (CHANGES_RESPONSE_SCHEMA)
 * — net-change reasoning belongs to the reduce stage, not here.
 */
function createExtractionPrompt(
  packageName: string,
  currentVersion: string,
  latestVersion: string,
  chunk: ChangelogChunk,
  chunkCount: number
): string {
  return `The npm package "${packageName}" is being upgraded from ${currentVersion} to ${latestVersion}.
Below is ${chunkCount > 1 ? 'a part of ' : ''}the changelog for this upgrade. List every change that affects package behaviour (e.g. features and fixes) while omitting internal changes".

[changelog]
${chunk.text}
[/changelog]`;
}

/**
 * Reduce prompt: the model only groups and prunes candidate ids — it never
 * rewrites item text (the result shape is CHANGES_REDUCTION_SCHEMA). Net-change
 * cancellation that needs interval reasoning (a fix for a problem introduced
 * within the range) is handled deterministically in code, not asked of the
 * model; selection/trimming for length is handled by enforceItemBudget.
 */
function createReducePrompt(
  packageName: string,
  currentVersion: string,
  latestVersion: string,
  items: ChangeItem[],
): string {
  const candidates = items.map((item, id) => ({ id, ...item }));
  return `The npm package "${packageName}" is being upgraded from ${currentVersion} to ${latestVersion}.
Below are entries extracted from the changelogs in between, newest first, each with an "id".

Report the net effect of moving from ${currentVersion} to ${latestVersion} by pruning entries:
- Put ids that describe the SAME underlying change in one "merges" group: paraphrases of one change (e.g. "is now ESM-only" and "migrated from CommonJS to ESM"), or one requirement or feature that evolved across versions (e.g. experimental then stable, or a minimum raised more than once). Set "keep" to the id whose description best represents the overall change.
- List ids under "drop" only when changes cancel out — e.g. a capability added and then reverted.
- All other entries will be preserved

[candidate-changes]
${JSON.stringify(candidates.map((c) => ({ id: c.id, description: c.description, version: c.version })), null, 1)}
[/candidate-changes]`;
}

/**
 * Parses the model's reply as JSON, returning null if it isn't valid. With
 * json_schema structured outputs the content is always a raw JSON object; the
 * only way to land here with invalid JSON is a truncated (length-capped) reply,
 * which the caller handles with one corrective retry.
 */
function parseJsonContent(content: string): unknown {
  try {
    return JSON.parse(content.trim());
  } catch {
    return null;
  }
}

/**
 * A single structured request. The schema both enforces and documents the
 * output shape (its field `description`s are sent to the model), so the prompt
 * never restates it.
 */
interface LlmRequest {
  prompt: string;
  systemPrompt: string;
  schema: ResponseSchema;
  maxTokens: number;
  label: string;
}

function buildParams(ctx: LlmContext, req: LlmRequest): ChatCompletionCreateParamsNonStreaming {
  const params: ChatCompletionCreateParamsNonStreaming = {
    model: ctx.model,
    messages: [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: req.prompt },
    ],
    max_completion_tokens: req.maxTokens,
    response_format: { type: 'json_schema', json_schema: req.schema },
  };
  if (!ctx.compat.dropTemperature) params.temperature = 0;
  return params;
}

/**
 * Calls the model with `json_schema` structured outputs, retrying once without
 * `temperature` if the model rejects it.
 *
 * The retry decision is based on what THIS attempt sent, never on the shared
 * compat flag (see CompatState). The loop is bounded: a request is only retried
 * after dropping a param it actually sent, so it can retry at most once.
 */
async function callModel(ctx: LlmContext, req: LlmRequest): Promise<ChatCompletion> {
  let attempt = 0;
  while (true) {
    let sent: ChatCompletionCreateParamsNonStreaming | undefined;
    try {
      const response = await ctx.run(() => {
        // Build inside the limiter slot so queued calls pick up the
        // dropTemperature fallback discovered while they waited
        sent = buildParams(ctx, req);
        ctx.debug?.request(req.label, ++attempt, sent);
        return ctx.create(sent);
      });
      ctx.debug?.response(req.label, response);
      if (response.usage) {
        globalTokenTracker.recordUsage({
          promptTokens: response.usage.prompt_tokens || 0,
          completionTokens: response.usage.completion_tokens || 0,
          totalTokens: response.usage.total_tokens || 0,
        });
      }
      return response;
    } catch (error) {
      ctx.debug?.error(req.label, error);
      const message = error instanceof Error ? error.message : String(error);
      if (!sent) throw error;

      if (sent.temperature !== undefined && /temperature/i.test(message)) {
        ctx.compat.dropTemperature = true;
        ctx.debug?.event(req.label, 'API rejected temperature — retrying without it');
        continue;
      }

      throw error;
    }
  }
}

/**
 * Calls the model and parses its reply as JSON, retrying once with a corrective
 * instruction if the first reply is unparseable. Returns the raw parsed value;
 * callers coerce it into the shape they expect.
 */
async function requestJson(ctx: LlmContext, req: LlmRequest): Promise<unknown> {
  let response = await callModel(ctx, req);
  let parsed = parseJsonContent(response.choices[0]?.message?.content ?? '');

  if (parsed === null) {
    ctx.debug?.event(req.label, 'response was not valid JSON — retrying with a corrective instruction');
    const retry: LlmRequest = {
      ...req,
      prompt: `${req.prompt}\n\nYour previous reply could not be parsed as JSON. Reply with ONLY a valid JSON object matching the requested schema.`,
      label: `${req.label} (json retry)`,
    };
    response = await callModel(ctx, retry);
    parsed = parseJsonContent(response.choices[0]?.message?.content ?? '');
    if (parsed === null) {
      const error = new Error('Model did not return valid JSON');
      ctx.debug?.error(req.label, error);
      throw error;
    }
  }

  return parsed;
}

function isFulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === 'fulfilled';
}

/**
 * Summarizes a changelog with a two-stage structured pipeline:
 * 1. Extract: each changelog chunk is converted to structured ChangeItems
 *    (pure extraction — a task small models do reliably).
 * 2. Reduce: the model returns an id-only plan (which candidates to merge,
 *    which to drop as undone within the range); the merge and the size-budget
 *    selection are applied in code, not by the model. Skipped only for a
 *    single-version, within-budget changelog where there is nothing to reduce;
 *    the intra-range-fix elision runs in code regardless.
 */
export async function summarizeChangelog(
  packageInfo: PackageWithChangelog,
  apiKey: string,
  model: string,
  options: SummarizerOptions & { limiter?: Limiter; compat?: CompatState } = {}
): Promise<PackageWithSummary> {
  const { name, currentVersion, latestVersion, changelog } = packageInfo;
  const semverType = getSemverType(currentVersion, latestVersion || currentVersion);

  if (!changelog || !latestVersion) {
    return {
      ...packageInfo,
      summary: null,
      changes: null,
      semverType,
      error: 'No changelog available',
    };
  }

  if (!apiKey && !options.createCompletion) {
    return {
      ...packageInfo,
      summary: null,
      changes: null,
      semverType,
      error: 'OpenAI API key not provided',
    };
  }

  const ctx: LlmContext = {
    create: options.createCompletion ?? makeOpenAICreate(apiKey),
    model,
    compat: options.compat ?? { dropTemperature: false },
    run: options.limiter ?? createLimiter(options.concurrency ?? DEFAULT_CONCURRENCY),
    debug: createLlmDebugLogger(options.debug),
  };

  try {
    const cleaned = cleanChangelog(changelog);
    if (!cleaned) {
      return { ...packageInfo, summary: null, changes: [], semverType };
    }

    const sections = splitIntoSections(cleaned);
    const { chunks, omittedChunkCount } = chunkSections(sections, { maxChunks: options.maxLookback });
    const versionCount =
      new Set(sections.map(section => section.version).filter(Boolean)).size || 1;
    const budget = computeSummaryBudget({
      changelogChars: cleaned.length,
      versionCount,
      semverType,
    });

    const extractionResults = await Promise.allSettled(
      chunks.map(async (chunk, index) =>
        coerceChangeItems(
          await requestJson(ctx, {
            prompt: createExtractionPrompt(name, currentVersion, latestVersion, chunk, chunks.length),
            systemPrompt: 'You are an expert at extracting structured information from software changelogs. Be precise and factual.',
            schema: CHANGES_RESPONSE_SCHEMA,
            maxTokens: EXTRACTION_MAX_TOKENS,
            label: `${name} extract ${index + 1}/${chunks.length}`,
          })
        )
      )
    );

    const extracted = extractionResults.filter(isFulfilled).flatMap(result => result.value);
    if (extracted.length === 0) {
      const failure = extractionResults.find(result => result.status === 'rejected');
      if (failure && failure.status === 'rejected') {
        throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
      }
    }

    const chunkVersions = chunks.flatMap(chunk => chunk.versions);
    const coverage: SummaryCoverage = {
      totalChunks: chunks.length,
      failedChunks: extractionResults.filter(result => result.status === 'rejected').length,
      oldestVersionConsidered: chunkVersions.length > 0 ? chunkVersions[chunkVersions.length - 1] : null,
      clampedByLookback: omittedChunkCount > 0,
    };

    if (coverage.failedChunks > 0) {
      ctx.debug?.event(
        name,
        `partial summary: ${coverage.failedChunks} of ${coverage.totalChunks} extraction chunk(s) failed — see the ERROR entries above for the cause`
      );
    }

    // Drop intra-range fixes before reduce (no wasted attention on doomed
    // items) and again after (in case the merge re-surfaces one)
    let items = dropIntraRangeFixes(extracted, currentVersion, latestVersion);

    // Reduce whenever cross-version reasoning could matter — more than one
    // chunk, more than one released version in scope, or more items than the
    // budget — so net-change merges/drops aren't lost on a single small chunk
    // that happens to span several versions.
    const needsReduce =
      items.length > 0 && (chunks.length > 1 || versionCount > 1 || items.length > budget.targetItems);
    if (needsReduce) {
      const plan = coerceReductionPlan(
        await requestJson(ctx, {
          prompt: createReducePrompt(name, currentVersion, latestVersion, items),
          systemPrompt: 'You are an expert at prioritizing and deduplicating software changelog items.',
          schema: CHANGES_REDUCTION_SCHEMA,
          maxTokens: budget.maxOutputTokens,
          label: `${name} reduce`,
        })
      );
      items = dropIntraRangeFixes(
        applyReductionPlan(items, plan),
        currentVersion,
        latestVersion
      );
    }

    items = enforceItemBudget(items, budget.targetItems);

    return {
      ...packageInfo,
      changes: items,
      summary: items.length > 0 ? renderChangeItemsText(items) : null,
      coverage,
      semverType,
    };
  } catch (error) {
    ctx.debug?.error(name, error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      ...packageInfo,
      summary: null,
      changes: null,
      semverType,
      error: `LLM summarization failed: ${errorMessage}`,
    };
  }
}

function makeOpenAICreate(apiKey: string): CreateChatCompletion {
  const openai = new OpenAI({ apiKey });
  return params => openai.chat.completions.create(params);
}

/**
 * Summarizes changelogs for multiple packages with a shared concurrency cap
 */
export async function summarizeChangelogs(
  packages: PackageWithChangelog[],
  apiKey: string,
  model: string = DEFAULT_MODEL,
  options: SummarizerOptions = {}
): Promise<PackageWithSummary[]> {
  const createCompletion =
    options.createCompletion ?? (apiKey ? makeOpenAICreate(apiKey) : undefined);
  const limiter = createLimiter(options.concurrency ?? DEFAULT_CONCURRENCY);
  const compat: CompatState = { dropTemperature: false };

  const results = await Promise.allSettled(
    packages.map(pkg => {
      const promise = summarizeChangelog(pkg, apiKey, model, {
        createCompletion,
        limiter,
        compat,
        maxLookback: options.maxLookback,
        debug: options.debug,
      });
      if (options.onProgress) {
        // Fire on settle so the counter advances even for packages that throw;
        // the original promise is still awaited in `results`.
        promise.then(() => options.onProgress!(pkg.name), () => options.onProgress!(pkg.name));
      }
      return promise;
    })
  );

  return results.map((result, index) => {
    if (result.status === 'fulfilled') {
      return result.value;
    } else {
      const errorMessage = result.reason instanceof Error ? result.reason.message : String(result.reason);
      return {
        ...packages[index],
        summary: null,
        error: errorMessage,
      };
    }
  });
}
