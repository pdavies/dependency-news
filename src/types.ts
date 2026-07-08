/**
 * Shared type definitions for the dependency-news CLI tool
 */

export interface Config {
  openai?: {
    apiKey?: string;
    model?: string;
  };
  github?: {
    token?: string;
  };
}

export interface Dependency {
  name: string;
  currentVersion: string;
}

export interface DependencyDiscoveryResult {
  dependencies: Dependency[];
  packageJsonPath: string;
}

export interface NpmPackageInfo {
  'dist-tags'?: {
    latest?: string;
    next?: string;
  };
  repository?: Repository;
  homepage?: string;
}

export interface Repository {
  type?: string;
  url?: string;
}

export interface PackageWithVersion extends Dependency {
  latestVersion?: string;
  repository?: Repository;
  homepage?: string;
  error?: string;
}

export interface GitHubRepo {
  owner: string;
  repo: string;
}

export interface GitHubRelease {
  tag_name: string;
  body?: string | null;
  published_at?: string;
}

export interface GitHubContent {
  content: string;
  encoding?: string;
}

export interface PackageWithChangelog extends PackageWithVersion {
  changelog?: string | null;
  changelogSource?: 'releases' | 'changelog' | null;
  changelogUrl?: string | null;
}

/**
 * Categories for individual changelog items, ordered by severity elsewhere
 */
export type ChangeCategory =
  | 'breaking'
  | 'security'
  | 'deprecation'
  | 'feature'
  | 'fix'
  | 'performance'
  | 'other';

export type ChangeImportance = 'high' | 'medium' | 'low';

/**
 * A single machine-readable change extracted from a changelog
 */
export interface ChangeItem {
  description: string;
  category: ChangeCategory;
  importance: ChangeImportance;
  /** Version the change shipped in, when identifiable (no leading "v") */
  version: string | null;
  /**
   * For fix/security items: the version where the problem being fixed first
   * appeared, when the changelog states it. Used to deterministically drop
   * fixes for problems introduced within the upgrade range (the user was
   * never exposed) — transcription the LLM does reliably, unlike the version
   * interval reasoning it would otherwise need.
   */
  introduced: string | null;
}

/**
 * How completely the changelog was covered by summarization, so partial
 * results are never presented as complete ones
 */
export interface SummaryCoverage {
  /**
   * Changelog chunks attempted with the LLM this run, after the lookback
   * clamp. Releases served from the extraction cache aren't counted, so a
   * fully-cached package reports 0 without implying nothing was covered.
   */
  totalChunks: number;
  /** Chunks whose LLM extraction failed; their changes are missing */
  failedChunks: number;
  /**
   * Oldest release actually included. Cached releases can extend this past
   * the lookback window, so it is not simply the window's lower edge.
   */
  oldestVersionConsidered: string | null;
  /**
   * True when older changelog entries were actually excluded. The lookback
   * cap bounds LLM spend, not coverage: releases beyond the window that are
   * already cached still contribute, so this is only set when an uncached
   * release had to be skipped.
   */
  clampedByLookback: boolean;
  /**
   * Versions of included releases whose notes were larger than one chunk and
   * therefore cut at the chunk limit — only the beginning was read, so their
   * changes may be missing. null stands for an oversized section that had no
   * parseable version.
   */
  truncatedVersions: (string | null)[];
}

export interface PackageWithSummary extends PackageWithChangelog {
  /** Plain-text rendering of `changes`, kept for plain consumers */
  summary?: string | null;
  /** Structured summary items; empty array means "no notable changes" */
  changes?: ChangeItem[] | null;
  coverage?: SummaryCoverage;
  semverType?: SemverType;
  error?: string;
}

export type SemverType = 'major' | 'minor' | 'patch' | 'unknown';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
