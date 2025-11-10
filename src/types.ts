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

export interface PackageWithSummary extends PackageWithChangelog {
  summary?: string | null;
  semverType?: SemverType;
  error?: string;
}

export type SemverType = 'major' | 'minor' | 'patch' | 'unknown';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}
