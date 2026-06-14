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
import type { SummaryBudget } from './summary-budget.js';
import {
  CHANGES_RESPONSE_SCHEMA,
  coerceChangeItems,
  dedupeChangeItems,
  dropIntraRangeFixes,
  enforceItemBudget,
  renderChangeItemsText,
} from './structured-summary.js';
import { createLimiter } from './concurrency.js';
import type { Limiter } from './concurrency.js';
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
}

/**
 * API-compat fallbacks discovered at runtime, shared across calls in one run
 * so the first package to hit an unsupported parameter teaches the rest.
 *
 * IMPORTANT: this state may only be used to build requests, never to decide
 * whether to retry. Calls run concurrently, so when a fallback is first
 * discovered, many in-flight requests built before the discovery all receive
 * the same rejection — and each of them must retry. Gating retries on "is the
 * flag already set?" means only the first failure retries and every other
 * concurrent call throws (this once failed five of six packages in a run).
 * Retry decisions are made from what each attempt actually sent.
 */
interface CompatState {
  /** Index into RESPONSE_FORMATS; bumps when the API rejects a format */
  formatIndex: number;
  dropTemperature: boolean;
}

interface LlmContext {
  create: CreateChatCompletion;
  model: string;
  compat: CompatState;
  run: Limiter;
}

const RESPONSE_FORMATS = ['json_schema', 'json_object', 'none'] as const;

const EXTRACTION_MAX_TOKENS = 1500;
const DEFAULT_CONCURRENCY = 4;

const SYSTEM_PROMPT =
  'You convert software changelogs into structured JSON data. Respond with a single JSON object and nothing else.';

/**
 * Shared schema description. Always included in prompts so the json_object
 * and plain-text fallback paths work without structured-output enforcement.
 */
const ITEM_FORMAT_INSTRUCTIONS = `Respond with a JSON object of this exact form:
{"changes": [{"description": "...", "category": "...", "importance": "...", "version": "..." or null, "introduced": "..." or null}]}

Field rules:
- "description": one factual sentence (under 25 words) stating what changed for users of the package. Name the specific API, option, or behaviour affected. No marketing language, no "New feature:" prefixes.
- "category": exactly one of:
  - "breaking": existing code or config may stop working or behave differently without user action
  - "security": fixes or mitigates a vulnerability
  - "deprecation": still works but is now discouraged or scheduled for removal
  - "feature": new capability or option
  - "fix": corrects unintended behaviour
  - "performance": faster or smaller with no behaviour change
  - "other": user-facing but none of the above
- "importance": exactly one of:
  - "high": most users must act or will clearly notice (breaking changes, security fixes, changed defaults, headline features)
  - "medium": affects common usage but requires no action
  - "low": edge cases and minor polish
- "version": the version the change shipped in if identifiable from the headings, otherwise null.
- "introduced": for "fix" and "security" items only — the version where the problem being fixed FIRST APPEARED, when the notes state it (e.g. "fixes a vulnerability in 5.6.1" or "fixes a regression introduced in 2.3.0" → "5.6.1" / "2.3.0"); otherwise null.

Never include items about: documentation, typos, tests, CI, build or release tooling, code style, internal refactors, contributor lists, or dependency version bumps (unless the notes say the bump changes behaviour or fixes a vulnerability).
If nothing qualifies, return {"changes": []}.`;

/**
 * Rules for reporting only the net effect of the upgrade. Included in BOTH
 * the extraction and reduce prompts: small changelogs fit in one chunk and
 * skip the reduce stage entirely, so extraction cannot rely on reduce to
 * cancel intra-range churn. Note the fix-for-introduced-bug rule works from
 * the fix item alone — changelogs never announce "vulnerability introduced",
 * so there is no introduction item to pair the fix with; the only evidence
 * is the version mentioned in the fix's own notes.
 */
function netChangeRules(currentVersion: string, latestVersion: string): string {
  return `Report only the NET change for a user moving from ${currentVersion} to ${latestVersion}. A change that appears and is undone within this range is invisible to that user — omit it:
- A fix for a bug or vulnerability that did not exist in ${currentVersion} because it was introduced in a later version within this range. Example: upgrading 5.3.0 to 5.6.2, where a vulnerability was introduced in 5.6.1 and fixed in 5.6.2 — the user was never exposed, so do not report it. If you cannot tell when the problem was introduced, keep the item.
- A feature added and then removed or reverted within this range.
- When the same requirement or behaviour changed more than once (e.g. the minimum Node version was raised twice), report ONE item describing only the final state.
- When a feature evolved within this range (e.g. experimental, then stable), report only its final state.`;
}

function describeChunkRange(chunk: ChangelogChunk): string {
  if (chunk.versions.length === 0) return '';
  if (chunk.versions.length === 1) return ` (version ${chunk.versions[0]})`;
  return ` (versions ${chunk.versions[0]} to ${chunk.versions[chunk.versions.length - 1]})`;
}

function createExtractionPrompt(
  packageName: string,
  currentVersion: string,
  latestVersion: string,
  chunk: ChangelogChunk,
  chunkIndex: number,
  chunkCount: number
): string {
  const partLabel =
    chunkCount > 1
      ? `part ${chunkIndex + 1} of ${chunkCount} of the changelog${describeChunkRange(chunk)}`
      : 'the changelog';

  return `The npm package "${packageName}" is being upgraded from ${currentVersion} to ${latestVersion}.
Below is ${partLabel} for this upgrade. Extract every user-facing change as an item in the "changes" array.

${ITEM_FORMAT_INSTRUCTIONS}

${netChangeRules(currentVersion, latestVersion)}

[changelog]
${chunk.text}
[/changelog]`;
}

function createReducePrompt(
  packageName: string,
  currentVersion: string,
  latestVersion: string,
  items: ChangeItem[],
  budget: SummaryBudget,
  versionsOmitted: boolean
): string {
  return `The npm package "${packageName}" is being upgraded from ${currentVersion} to ${latestVersion}.
The JSON below contains candidate changes extracted from the changelogs of the versions in between, in changelog order (newest first).${versionsOmitted ? ' Changelogs for the oldest versions in the range were omitted for length.' : ''}

Produce the final summary of this upgrade as a "changes" array by applying these steps:
1. Merge items that describe the same underlying change, even when worded differently — e.g. "is now ESM-only" and "migrated from CommonJS to ESM" are ONE change. Keep the earliest version it shipped in.
2. Apply the net-change rules below, removing or collapsing items accordingly. Steps 1 and 2 apply to "breaking" and "security" items exactly like any other item: two breaking items about the same requirement (e.g. the minimum Node version, raised twice) become ONE item with the final value.
3. After steps 1 and 2, never drop a surviving "breaking" or "security" item to save space.
4. Of the rest, keep only the most important so the array has at most ${budget.targetItems} items in total. Prefer "high" importance, then "medium"; include "low" only if space remains.

${netChangeRules(currentVersion, latestVersion)}

${ITEM_FORMAT_INSTRUCTIONS}

[candidate-changes]
${JSON.stringify({ changes: items }, null, 1)}
[/candidate-changes]`;
}

/**
 * Extracts a JSON value from model output, tolerating code fences and prose
 */
function parseJsonContent(content: string): unknown {
  let text = content.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();

  try {
    return JSON.parse(text);
  } catch {
    // Fall through to brace extraction
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // Unparseable
    }
  }
  return null;
}

function buildParams(ctx: LlmContext, prompt: string, maxTokens: number): ChatCompletionCreateParamsNonStreaming {
  const params: ChatCompletionCreateParamsNonStreaming = {
    model: ctx.model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    max_completion_tokens: maxTokens,
  };
  if (!ctx.compat.dropTemperature) params.temperature = 0;
  const format = RESPONSE_FORMATS[ctx.compat.formatIndex];
  if (format === 'json_schema') {
    params.response_format = { type: 'json_schema', json_schema: CHANGES_RESPONSE_SCHEMA };
  } else if (format === 'json_object') {
    params.response_format = { type: 'json_object' };
  }
  return params;
}

/**
 * Calls the model with the strictest response format the API has accepted so
 * far this run, downgrading (json_schema → json_object → none) and dropping
 * unsupported sampling params when the API rejects them.
 *
 * Retry decisions are based on what THIS attempt sent, never on the shared
 * compat flags (see CompatState). The loop is bounded: each retry advances
 * the shared state past what this attempt sent, so rebuilt params weaken
 * monotonically toward a bare request.
 */
async function callModel(ctx: LlmContext, prompt: string, maxTokens: number): Promise<ChatCompletion> {
  while (true) {
    let sent: ChatCompletionCreateParamsNonStreaming | undefined;
    try {
      const response = await ctx.run(() => {
        // Build inside the limiter slot so queued calls pick up compat
        // fallbacks discovered while they waited
        sent = buildParams(ctx, prompt, maxTokens);
        return ctx.create(sent);
      });
      if (response.usage) {
        globalTokenTracker.recordUsage({
          promptTokens: response.usage.prompt_tokens || 0,
          completionTokens: response.usage.completion_tokens || 0,
          totalTokens: response.usage.total_tokens || 0,
        });
      }
      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!sent) throw error;

      if (sent.temperature !== undefined && /temperature/i.test(message)) {
        ctx.compat.dropTemperature = true;
        continue;
      }

      const sentFormatIndex = RESPONSE_FORMATS.indexOf(
        sent.response_format?.type === 'json_schema'
          ? 'json_schema'
          : sent.response_format?.type === 'json_object'
            ? 'json_object'
            : 'none'
      );
      if (
        sentFormatIndex < RESPONSE_FORMATS.length - 1 &&
        /response_format|json_schema|json_object|structured output/i.test(message)
      ) {
        ctx.compat.formatIndex = Math.max(ctx.compat.formatIndex, sentFormatIndex + 1);
        continue;
      }

      throw error;
    }
  }
}

/**
 * Calls the model and parses the response into ChangeItem[], retrying once
 * with a corrective instruction if the response is not valid JSON
 */
async function requestChangeItems(ctx: LlmContext, prompt: string, maxTokens: number): Promise<ChangeItem[]> {
  let response = await callModel(ctx, prompt, maxTokens);
  let parsed = parseJsonContent(response.choices[0]?.message?.content ?? '');

  if (parsed === null) {
    const retryPrompt = `${prompt}\n\nYour previous reply could not be parsed as JSON. Reply with ONLY a valid JSON object matching the format above.`;
    response = await callModel(ctx, retryPrompt, maxTokens);
    parsed = parseJsonContent(response.choices[0]?.message?.content ?? '');
    if (parsed === null) {
      throw new Error('Model did not return valid JSON');
    }
  }

  return coerceChangeItems(parsed);
}

function isFulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === 'fulfilled';
}

/**
 * Summarizes a changelog with a two-stage structured pipeline:
 * 1. Extract: each changelog chunk is converted to structured ChangeItems
 *    (pure extraction — a task small models do reliably).
 * 2. Reduce: the combined items are merged, net-change-filtered (e.g. a bug
 *    introduced and fixed within the range disappears), and the most important
 *    are selected within a size budget derived from the upgrade's scale.
 * The reduce stage is skipped when one chunk already fits the budget.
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
    compat: options.compat ?? { formatIndex: 0, dropTemperature: false },
    run: options.limiter ?? createLimiter(options.concurrency ?? DEFAULT_CONCURRENCY),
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
      chunks.map((chunk, index) =>
        requestChangeItems(
          ctx,
          createExtractionPrompt(name, currentVersion, latestVersion, chunk, index, chunks.length),
          EXTRACTION_MAX_TOKENS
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

    // Drop intra-range fixes before reduce (no wasted attention on doomed
    // items) and again after (in case reduce re-synthesizes one)
    let items = dropIntraRangeFixes(dedupeChangeItems(extracted), currentVersion, latestVersion);

    const needsReduce = items.length > 0 && (chunks.length > 1 || items.length > budget.targetItems);
    if (needsReduce) {
      const reducePrompt = createReducePrompt(
        name,
        currentVersion,
        latestVersion,
        items,
        budget,
        omittedChunkCount > 0
      );
      items = dropIntraRangeFixes(
        dedupeChangeItems(await requestChangeItems(ctx, reducePrompt, budget.maxOutputTokens)),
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
  const compat: CompatState = { formatIndex: 0, dropTemperature: false };

  const results = await Promise.allSettled(
    packages.map(pkg => {
      const promise = summarizeChangelog(pkg, apiKey, model, {
        createCompletion,
        limiter,
        compat,
        maxLookback: options.maxLookback,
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
