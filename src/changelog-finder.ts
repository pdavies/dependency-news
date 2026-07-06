import fetch, { Response } from 'node-fetch';
import { parse } from 'semver';
import { extractMinVersion } from './version-utils.js';
import type { PackageWithVersion, PackageWithChangelog, GitHubRepo, GitHubRelease, Repository } from './types.js';

const GITHUB_API = 'https://api.github.com';

interface ChangelogFile {
  content: string;
  filename: string;
}

/**
 * Extracts GitHub owner/repo from repository URL
 */
function extractGitHubRepo(repository?: Repository): GitHubRepo | null {
  if (!repository || !repository.url) {
    return null;
  }

  const url = repository.url;
  // Handle various formats: git+https://github.com/owner/repo.git, https://github.com/owner/repo, etc.
  const match = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);
  
  if (match) {
    return {
      owner: match[1],
      repo: match[2],
    };
  }

  return null;
}

/**
 * Checks if a GitHub API response indicates rate limiting
 */
function checkRateLimit(response: Response): void {
  if (response.status === 403) {
    const rateLimitRemaining = response.headers.get('x-ratelimit-remaining');
    const rateLimitReset = response.headers.get('x-ratelimit-reset');
    
    if (rateLimitRemaining === '0' || parseInt(rateLimitRemaining || '0', 10) === 0) {
      let message = 'GitHub API rate limit exceeded.';
      
      if (rateLimitReset) {
        const resetDate = new Date(parseInt(rateLimitReset, 10) * 1000);
        const minutesUntilReset = Math.ceil((resetDate.getTime() - Date.now()) / 60000);
        message += ` Rate limit resets in ${minutesUntilReset} minute${minutesUntilReset !== 1 ? 's' : ''}.`;
      }
      
      message += ' Consider setting DEP_NEWS_GITHUB_TOKEN.';
      throw new Error(message);
    }
  }
}

const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 20;

/**
 * Returns true once a page of releases is entirely at or below the user's
 * current version of the target package, so pagination can stop.
 *
 * Why "entirely", not "first release at or below current": projects publish
 * maintenance releases of old major lines interleaved (by date) with current
 * releases — e.g. wrangler@3.114.x backports appear between wrangler@4.x
 * releases. Stopping at the first release <= current would halt pagination at
 * such a backport while in-range releases still lie on later pages (this
 * truncated a wrangler 4.40→4.100 changelog at 4.52). Requiring the whole
 * page to be at or below current means an old backport only stops us when
 * nothing newer shares its page — i.e. when we are genuinely past the range.
 * (A 100-release page containing only old-line releases of the target package
 * could still stop us early, but that needs a page-sized gap in current-line
 * releases, which implies a near-dormant package.)
 *
 * Releases scoped to other packages in a monorepo are ignored; unscoped tags
 * are tentatively treated as the target package.
 */
export function hasPagedPastCurrentVersion(
  releases: GitHubRelease[],
  packageName: string | null,
  currentVersion: string
): boolean {
  const current = parse(extractMinVersion(currentVersion));
  if (!current) return false;

  let sawAtOrBelowCurrent = false;
  for (const release of releases) {
    const parsed = parseReleaseTag(release.tag_name || '');
    if (parsed.packageName !== null && parsed.packageName !== packageName) {
      continue;
    }
    const releaseVersion = parse(parsed.version);
    if (!releaseVersion) continue;
    if (releaseVersion.compare(current) > 0) {
      return false;
    }
    sawAtOrBelowCurrent = true;
  }
  return sawAtOrBelowCurrent;
}

/**
 * Fetches GitHub releases for a repository, paginating until the target
 * package's current version is reached (busy monorepos can push the relevant
 * releases far past the first page) or MAX_RELEASE_PAGES as a backstop
 */
async function fetchGitHubReleases(
  owner: string,
  repo: string,
  githubToken: string | null = null,
  stopAt?: { packageName: string | null; currentVersion: string }
): Promise<GitHubRelease[] | null> {
  try {
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'dependency-news-cli',
    };

    if (githubToken) {
      headers['Authorization'] = `Bearer ${githubToken}`;
    }

    const allReleases: GitHubRelease[] = [];

    for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
      const response = await fetch(
        `${GITHUB_API}/repos/${owner}/${repo}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`,
        { headers }
      );

      // Check for rate limiting before processing response
      checkRateLimit(response);

      if (!response.ok) {
        if (response.status === 404) {
          return allReleases.length > 0 ? allReleases : null;
        }
        // GitHub only exposes the first 1000 list results; a 422 past that
        // point means we've read everything available, not a failure
        if (response.status === 422 && allReleases.length > 0) {
          break;
        }
        throw new Error(`GitHub API error: ${response.statusText}`);
      }

      const releases = await response.json() as GitHubRelease[];
      allReleases.push(...releases);

      if (releases.length < RELEASES_PER_PAGE) {
        break; // Last page
      }
      if (stopAt && hasPagedPastCurrentVersion(releases, stopAt.packageName, stopAt.currentVersion)) {
        break;
      }
    }

    return allReleases.length > 0 ? allReleases : null;
  } catch (error) {
    // Re-throw rate limit errors as-is
    if (error instanceof Error && error.message.includes('rate limit')) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to fetch releases: ${message}`);
  }
}

/**
 * Fetches CHANGELOG.md content from GitHub
 */
async function fetchChangelogFile(owner: string, repo: string, githubToken: string | null = null): Promise<ChangelogFile | null> {
  const changelogNames = ['CHANGELOG.md', 'CHANGES.md', 'HISTORY.md', 'CHANGELOG.txt'];
  
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'dependency-news-cli',
  };

  if (githubToken) {
    headers['Authorization'] = `Bearer ${githubToken}`;
  }

  for (const filename of changelogNames) {
    try {
      const response = await fetch(
        `${GITHUB_API}/repos/${owner}/${repo}/contents/${filename}`,
        { headers }
      );

      // Check for rate limiting before processing response
      checkRateLimit(response);

      if (response.ok) {
        const data = await response.json() as { content?: string; encoding?: string };
        if (data.content) {
          // Decode base64 content
          const content = Buffer.from(data.content, 'base64').toString('utf-8');
          return { content, filename };
        }
      }
    } catch (error) {
      // Re-throw rate limit errors
      if (error instanceof Error && error.message.includes('rate limit')) {
        throw error;
      }
      // Continue to next filename for other errors
    }
  }

  return null;
}

/**
 * Parses a release tag to extract package name and version.
 * Handles formats like:
 * - "4.0.0" -> { packageName: null, version: "4.0.0" }
 * - "v4.0.0" -> { packageName: null, version: "4.0.0" }
 * - "foo@4.0.0" -> { packageName: "foo", version: "4.0.0" }
 * - "@scope/foo@4.0.0" -> { packageName: "@scope/foo", version: "4.0.0" }
 */
export function parseReleaseTag(tagName: string): { packageName: string | null; version: string } {
  // Match scoped packages like @scope/foo@1.0.0
  const scopedMatch = tagName.match(/^(@[^@/]+\/[^@]+)@(.+)$/);
  if (scopedMatch) {
    return { packageName: scopedMatch[1], version: scopedMatch[2].replace(/^v/, '') };
  }

  // Match unscoped packages like foo@1.0.0
  const unscopedMatch = tagName.match(/^([^@]+)@(.+)$/);
  if (unscopedMatch) {
    return { packageName: unscopedMatch[1], version: unscopedMatch[2].replace(/^v/, '') };
  }

  // Just a version number (with optional v prefix)
  return { packageName: null, version: tagName.replace(/^v/, '') };
}

/**
 * Filters releases/changelog entries between currentVersion and latestVersion.
 * For releases (isReleases=true), also filters by packageName to support monorepo releases.
 * 
 * Monorepo handling:
 * - If a release tag includes a package name (e.g., "foo@4.0.0"), it will only be included
 *   if the package name matches the dependency we're looking for.
 * - If a release tag is just a version (e.g., "4.0.0" or "v4.0.0"), it's included based
 *   on version matching only (tentative matching for non-monorepo or root package releases).
 */
export function filterChangelogRange(
  content: GitHubRelease[] | string,
  currentVersion: string,
  latestVersion: string,
  isReleases = false,
  packageName: string | null = null
): GitHubRelease[] | string | null {
  if (!content) return null;

  try {
    const currentMin = extractMinVersion(currentVersion);
    const current = parse(currentMin);
    const latest = parse(latestVersion);

    if (!current || !latest) {
      return content; // Return all if we can't parse versions
    }

    if (isReleases && Array.isArray(content)) {
      // Filter releases array
      const inRange = content.filter(release => {
        const parsed = parseReleaseTag(release.tag_name || '');
        const releaseVersion = parse(parsed.version);
        if (!releaseVersion) return false;

        // Check version range first
        const inVersionRange = releaseVersion.compare(current) > 0 && releaseVersion.compare(latest) <= 0;
        if (!inVersionRange) return false;

        // If the release has a package name, check if it matches our target package
        if (parsed.packageName !== null) {
          // Release is scoped to a specific package - only include if it matches
          return packageName !== null && parsed.packageName === packageName;
        }

        // Release has no package name prefix - include it (tentative matching)
        return true;
      });

      // For stable-to-stable upgrades, skip prerelease tags (e.g. v13.0.0-0):
      // their notes get repeated in the final release, so including both
      // duplicates content and misattributes changes to the prerelease.
      // Fall back to the full set if only prereleases exist in the range.
      const endpointsArePrerelease = current.prerelease.length > 0 || latest.prerelease.length > 0;
      if (!endpointsArePrerelease) {
        const stableOnly = inRange.filter(release => {
          const parsed = parse(parseReleaseTag(release.tag_name || '').version);
          return parsed !== null && parsed.prerelease.length === 0;
        });
        if (stableOnly.length > 0) return stableOnly;
      }
      return inRange;
    } else if (typeof content === 'string') {
      // For changelog files, we'll extract sections between versions
      // This is a simplified version - could be enhanced with better parsing
      const lines = content.split('\n');
      const relevantLines: string[] = [];
      let inRange = false;

      for (const line of lines) {
        // Look for version headers (e.g., ## 1.2.3, [1.2.3], etc.)
        const versionMatch = line.match(/(\d+\.\d+\.\d+)/);
        if (versionMatch) {
          const lineVersion = parse(versionMatch[1]);
          if (lineVersion) {
            if (lineVersion.compare(latest) <= 0 && lineVersion.compare(current) > 0) {
              inRange = true;
              relevantLines.push(line);
            } else if (lineVersion.compare(current) <= 0) {
              break; // We've gone past the current version
            } else {
              inRange = false;
            }
          }
        } else if (inRange) {
          relevantLines.push(line);
        }
      }

      return relevantLines.length > 0 ? relevantLines.join('\n') : content;
    }
    
    return content;
  } catch (error) {
    return content; // Return all if parsing fails
  }
}

/**
 * Finds changelog information for a package
 */
export async function findChangelog(
  packageInfo: PackageWithVersion,
  githubToken: string | null = null
): Promise<PackageWithChangelog> {
  const { currentVersion, latestVersion, repository } = packageInfo;

  if (!repository || !latestVersion) {
    return {
      ...packageInfo,
      changelog: null,
      changelogSource: null,
      changelogUrl: null,
    };
  }

  const githubRepo = extractGitHubRepo(repository);
  
  if (!githubRepo) {
    return {
      ...packageInfo,
      changelog: null,
      changelogSource: null,
      changelogUrl: null,
    };
  }

  const { owner, repo } = githubRepo;

  // Try releases first
  try {
    const releases = await fetchGitHubReleases(owner, repo, githubToken, {
      packageName: packageInfo.name,
      currentVersion,
    });
    
    if (releases && releases.length > 0) {
      const filteredReleases = filterChangelogRange(releases, currentVersion, latestVersion, true, packageInfo.name);
      
      if (filteredReleases && Array.isArray(filteredReleases) && filteredReleases.length > 0) {
        // Combine release notes
        const releaseNotes = filteredReleases
          .map(r => `## ${r.tag_name}\n\n${r.body || 'No release notes'}`)
          .join('\n\n---\n\n');

        return {
          ...packageInfo,
          changelog: releaseNotes,
          changelogSource: 'releases',
          changelogUrl: `https://github.com/${owner}/${repo}/releases`,
        };
      }
    }
  } catch (error) {
    // If it's a rate limit error, re-throw it
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.includes('rate limit')) {
      throw error;
    }
    // Fall through to changelog file for other errors
  }

  // Fallback to CHANGELOG.md
  try {
    const changelogFile = await fetchChangelogFile(owner, repo, githubToken);
    
    if (changelogFile) {
      const filteredContent = filterChangelogRange(
        changelogFile.content,
        currentVersion,
        latestVersion,
        false
      );

      return {
        ...packageInfo,
        changelog: typeof filteredContent === 'string' ? filteredContent : changelogFile.content,
        changelogSource: 'changelog',
        changelogUrl: `https://github.com/${owner}/${repo}/blob/main/${changelogFile.filename}`,
      };
    }
  } catch (error) {
    // If it's a rate limit error, re-throw it
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.includes('rate limit')) {
      throw error;
    }
    // No changelog found for other errors
  }

  return {
    ...packageInfo,
    changelog: null,
    changelogSource: null,
    changelogUrl: `https://github.com/${owner}/${repo}`,
  };
}

/**
 * Finds changelogs for multiple packages
 */
export async function findChangelogs(
  packages: PackageWithVersion[],
  githubToken: string | null = null,
  onProgress?: (name: string) => void
): Promise<PackageWithChangelog[]> {
  const results = await Promise.allSettled(
    packages.map(pkg => {
      const promise = findChangelog(pkg, githubToken);
      if (onProgress) {
        // Fire on settle (success or failure) so the counter always advances.
        // The original promise is still in `results`, so this extra handler
        // never causes an unhandled rejection.
        promise.then(() => onProgress(pkg.name), () => onProgress(pkg.name));
      }
      return promise;
    })
  );

  // Check if any failures are rate limit errors - if so, throw immediately
  for (const result of results) {
    if (result.status === 'rejected') {
      const errorMessage = result.reason instanceof Error ? result.reason.message : String(result.reason);
      if (errorMessage.includes('rate limit')) {
        throw result.reason;
      }
    }
  }

  return results.map((result, index) => {
    if (result.status === 'fulfilled') {
      return result.value;
    } else {
      const errorMessage = result.reason instanceof Error ? result.reason.message : String(result.reason);
      return {
        ...packages[index],
        changelog: null,
        error: errorMessage,
      };
    }
  });
}
