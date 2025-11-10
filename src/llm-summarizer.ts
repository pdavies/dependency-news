import OpenAI from 'openai';
import { parse } from 'semver';
import { extractMinVersion } from './version-utils.js';
import { DEFAULT_MODEL } from './config.js';
import type { PackageWithChangelog, PackageWithSummary, SemverType, TokenUsage } from './types.js';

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
 * Creates a prompt for the LLM to summarize changelog
 */
function createPrompt(packageName: string, currentVersion: string, latestVersion: string, changelog: string): string {
  return `You are analyzing changelog information for the npm package "${packageName}" updating from version ${currentVersion} to ${latestVersion}.

Extract and summarize the key changes from the following changelog text. Focus on BREAKING changes, DEPRECATION warnings,
SECURITY updates, major new features, and important bug fixes.

[changelog]
${changelog}
[/changelog]

Your summary will be shown to a user in the context of the package update so there is no need for any intro.
All that matters is the overall change from ${currentVersion} to ${latestVersion}, so:
- Don't mention specific version numbers.
- Don't mention e.g. a fix for a bug that was only introduced after ${currentVersion} - nothing has changed overall
- If an experimental feature is added and later made official, report on the feature but not that it was ever experimental

Tag items with [BREAKING], [DEPRECATION], or [SECURITY] when applicable.
NEVER mention an absence of changes. e.g. NEVER say '• **[BREAKING]**: None noted in the changelog.' or anything similar.
Don't mention docs updates or dependency bumps unless they are stated to change behaviour, fix bugs, or resolve security issues.
Don't prefix a change with "New feature: " etc - just say what the change is.

Provide a concise bulleted summary highlighting the most important changes.
Provide ONLY the bullets without a heading, intro or outro.
If there are breaking changes, make sure to highlight them prominently.`;
}

/**
 * Summarizes changelog using OpenAI
 * Future: Can be extended to support Anthropic and other providers
 */
export async function summarizeChangelog(
  packageInfo: PackageWithChangelog,
  apiKey: string,
  model: string
): Promise<PackageWithSummary> {
  const { name, currentVersion, latestVersion, changelog } = packageInfo;

  if (!changelog || !latestVersion) {
    return {
      ...packageInfo,
      summary: null,
      semverType: getSemverType(currentVersion, latestVersion || currentVersion),
      error: 'No changelog available',
    };
  }

  if (!apiKey) {
    return {
      ...packageInfo,
      summary: null,
      semverType: getSemverType(currentVersion, latestVersion),
      error: 'OpenAI API key not provided',
    };
  }

  try {
    const openai = new OpenAI({ apiKey });
    
    // Cap the input tokens by truncating if necessary
    // Rough estimate: 1 token ≈ 4 characters
    const maxChars = 12000; // ~3000 tokens
    const truncatedChangelog = changelog.length > maxChars 
      ? changelog.substring(0, maxChars) + '\n\n[... truncated ...]'
      : changelog;

    const finalPrompt = createPrompt(name, currentVersion, latestVersion, truncatedChangelog);

    const response = await openai.chat.completions.create({
      model,
      messages: [
        {
          role: 'system',
          content: 'You are a helpful assistant that summarizes software changelogs concisely and accurately.',
        },
        {
          role: 'user',
          content: finalPrompt,
        },
      ],
      max_tokens: 500,
      temperature: 0.3,
    });

    const summary = response.choices[0]?.message?.content || 'No summary generated';

    // Record token usage to global tracker
    if (response.usage) {
      globalTokenTracker.recordUsage({
        promptTokens: response.usage.prompt_tokens || 0,
        completionTokens: response.usage.completion_tokens || 0,
        totalTokens: response.usage.total_tokens || 0,
      });
    }

    return {
      ...packageInfo,
      summary,
      semverType: getSemverType(currentVersion, latestVersion),
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      ...packageInfo,
      summary: null,
      semverType: getSemverType(currentVersion, latestVersion),
      error: `LLM summarization failed: ${errorMessage}`,
    };
  }
}

/**
 * Summarizes changelogs for multiple packages
 */
export async function summarizeChangelogs(
  packages: PackageWithChangelog[],
  apiKey: string,
  model: string = DEFAULT_MODEL
): Promise<PackageWithSummary[]> {
  const results = await Promise.allSettled(
    packages.map(pkg => summarizeChangelog(pkg, apiKey, model))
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
