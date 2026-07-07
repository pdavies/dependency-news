import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from 'openai/resources/chat/completions';
import { parse } from 'semver';
import { extractMinVersion } from './version-utils.js';
import { DEFAULT_MODEL } from './config.js';
import {
  cleanChangelog,
  splitIntoSections,
  dropForeignSections,
  chunkSections,
  sectionExceedsChunk,
} from './changelog-preprocessor.js';
import type { ChangelogChunk, ChangelogSection } from './changelog-preprocessor.js';
import { attributeItemsToSections } from './llm-cache.js';
import type { ExtractionCache } from './llm-cache.js';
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
   * Caps fresh LLM extraction per package, in chunks of ~8k changelog
   * characters: only the newest maxLookback chunks are ever sent to the
   * model. History beyond that is included when (and only as far as) it is
   * already contiguously covered by the extraction cache — the cap exists to
   * control cost, and cache hits are nearly free.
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
  /**
   * Optional on-disk cache of per-release extraction results (see
   * llm-cache.ts). Undefined disables caching entirely, which keeps tests and
   * library callers side-effect-free by default; the CLI opens one explicitly.
   */
  cache?: ExtractionCache;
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

const EXTRACTION_MAX_TOKENS = 10000;
const DEFAULT_CONCURRENCY = 4;

/**
 * Extraction prompt: pure extraction of every user-facing change. The shape of
 * each item and the exclusion rules live in the schema (CHANGES_RESPONSE_SCHEMA)
 * — net-change reasoning belongs to the reduce stage, not here.
 *
 * Deliberately range-independent: extraction results are cached per release
 * (llm-cache.ts), and an entry extracted during a 1.0→1.6 run must be equally
 * valid when a later 1.1→1.7 run covers the same release. So the prompt must
 * not mention the upgrade endpoints or how many chunks this run split the
 * changelog into — nothing run-specific beyond the release notes themselves.
 * The range was only ever framing here; reasoning about it belongs to reduce.
 * Changing this prompt's meaning requires bumping EXTRACTION_PROMPT_VERSION.
 */
function createExtractionPrompt(packageName: string, chunk: ChangelogChunk): string {
  return `Below are release notes for the npm package "${packageName}". List every change that affects users of the package (e.g. features and fixes) while omitting internal changes.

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

    const sections = dropForeignSections(
      splitIntoSections(cleaned),
      name,
      currentVersion,
      latestVersion
    );

    // Window pass: --max-lookback exists to control LLM cost, so what it caps
    // is fresh LLM work — the newest maxLookback chunks are the window where
    // extraction calls are allowed to happen. These chunks are NOT what gets
    // sent to the LLM (those are packed later, from cache misses only); this
    // chunking just measures the window in the flag's units.
    const { chunks: windowChunks, omittedSections } = chunkSections(sections, {
      maxChunks: options.maxLookback,
    });
    const versionCount =
      new Set(sections.map(section => section.version).filter(Boolean)).size || 1;
    const budget = computeSummaryBudget({
      changelogChars: cleaned.length,
      versionCount,
      semverType,
    });

    // Cache pass, per RELEASE rather than per chunk: chunk boundaries shift
    // between runs (see llm-cache.ts), so each section is looked up
    // individually. Only versionless sections are unconditionally LLM work —
    // they have no stable cache key.
    const cache = options.cache;
    const lookup = (section: ChangelogSection) =>
      cache && section.version ? cache.get(name, section.version, section.text) : null;

    // Truncation is a property of the section (its notes exceed one chunk),
    // so it is collected for every section the report includes — cached or
    // fresh, in or beyond the window. A cached entry was extracted from the
    // same truncated text (the hash keys the full text, the cut is
    // deterministic), so the warning holds on warm runs too.
    const truncatedVersions: (string | null)[] = [];
    const includeSection = (section: ChangelogSection) => {
      if (sectionExceedsChunk(section)) truncatedVersions.push(section.version);
    };

    // Inside the window a miss becomes LLM work.
    const cachedItems: ChangeItem[] = [];
    const missSections: ChangelogSection[] = [];
    for (const section of windowChunks.flatMap(chunk => chunk.sections)) {
      includeSection(section);
      const hit = lookup(section);
      if (hit) cachedItems.push(...hit);
      else missSections.push(section);
    }

    // Beyond the window, cached releases still contribute: the cap bounds
    // spend, and a hit is (nearly) free — it costs no extraction call, only a
    // slightly larger reduce input. A miss out here is never extracted, and
    // the walk stops at the first one so that coverage stays a contiguous
    // range down from the latest version: serving cached islands past a gap
    // would make "only looked as far back as vX" a lie. The trade-off of
    // extending coverage by cache warmth at all is that the same command can
    // report deeper history on a warm cache than on a cold one.
    let oldestBeyondWindow: string | null = null;
    let excludedByLookback = false;
    for (const section of omittedSections) {
      const hit = lookup(section);
      if (!hit) {
        excludedByLookback = true;
        break;
      }
      includeSection(section);
      cachedItems.push(...hit);
      oldestBeyondWindow = section.version;
    }

    // Only the misses get packed into chunks for LLM calls. With no cache (or
    // a cold one) this repacks the same section sequence with the same greedy
    // rule, reproducing the window chunks exactly. The lookback clamp was
    // already applied by the window pass, so it must not be applied again here.
    const llmChunks = chunkSections(missSections, { maxChunks: Number.MAX_SAFE_INTEGER }).chunks;

    const extractionResults = await Promise.allSettled(
      llmChunks.map(async (chunk, index) => {
        const items = coerceChangeItems(
          await requestJson(ctx, {
            prompt: createExtractionPrompt(name, chunk),
            systemPrompt: 'You are an expert at extracting structured information from software changelogs. Be precise and factual.',
            schema: CHANGES_RESPONSE_SCHEMA,
            maxTokens: EXTRACTION_MAX_TOKENS,
            label: `${name} extract ${index + 1}/${llmChunks.length}`,
          })
        );
        // Write-back, only for chunks that succeeded: the chunk's items are
        // attributed back to the releases they shipped in, one cache entry per
        // release, so future runs can hit them under any chunking phase. A
        // failed chunk writes nothing and is retried by the next run.
        if (cache) {
          for (const entry of attributeItemsToSections(chunk, items)) {
            cache.set(name, entry.section.version!, entry.section.text, entry.items);
          }
        }
        return items;
      })
    );

    // Cached items first, then this run's extractions. This loosens the reduce
    // prompt's newest-first ordering when hits and misses interleave, but each
    // candidate carries its own `version` field — which is what reduce actually
    // reasons over — and reconstructing exact section order would mean re-doing
    // attribution on the read path too. Not worth it.
    const extracted = [
      ...cachedItems,
      ...extractionResults.filter(isFulfilled).flatMap(result => result.value),
    ];
    if (extracted.length === 0) {
      const failure = extractionResults.find(result => result.status === 'rejected');
      if (failure && failure.status === 'rejected') {
        throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
      }
    }

    const windowVersions = windowChunks.flatMap(chunk => chunk.versions);
    const coverage: SummaryCoverage = {
      // Chunks attempted with the LLM this run; releases served from cache
      // aren't counted (a fully-cached package reports 0/0, which correctly
      // renders no partial-summary warning).
      totalChunks: llmChunks.length,
      failedChunks: extractionResults.filter(result => result.status === 'rejected').length,
      // Cached releases beyond the window extend coverage past it, so the
      // boundary is the oldest release actually included, and the clamp flag
      // is set only when the beyond-window walk really excluded something.
      oldestVersionConsidered:
        oldestBeyondWindow ??
        (windowVersions.length > 0 ? windowVersions[windowVersions.length - 1] : null),
      clampedByLookback: excludedByLookback,
      truncatedVersions,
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
    // chunk in the window, more than one released version, or more items than
    // the budget — so net-change merges/drops aren't lost on a single small
    // chunk that happens to span several versions. Gauged on the window
    // chunks, not the LLM chunks: a wide range served entirely from cache
    // still spans versions and still needs its net effect reasoned about.
    const needsReduce =
      items.length > 0 && (windowChunks.length > 1 || versionCount > 1 || items.length > budget.targetItems);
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
        cache: options.cache,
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
