import { parse } from 'semver';
import { extractMinVersion } from './version-utils.js';

/**
 * A contiguous slice of a changelog. Sections are cut at version-bearing
 * headers and at horizontal rules (see splitIntoSections), so one section is
 * usually exactly one release's notes. The exceptions:
 * - Preamble before the first version header, and text between a horizontal
 *   rule and the next version header, become sections with `version: null`.
 * - A release whose header has no parseable version ("## March 2024 release")
 *   doesn't start a section, so its body is absorbed into the preceding
 *   section: a section can carry one release plus such followers.
 * - A horizontal rule inside one release's notes cuts it in two; the tail
 *   becomes a separate `version: null` section.
 * Only version-bearing sections have a stable identity across runs, which is
 * why the extraction cache keys on them and never caches versionless ones.
 */
export interface ChangelogSection {
  /** Version parsed from the section's header line, if any */
  version: string | null;
  /**
   * Package name when the header scopes the version to a package, monorepo
   * release style ("## foo@4.2.0", "## @scope/foo@4.2.0"); null for plain
   * version headers ("## v4.2.0").
   */
  packageName?: string | null;
  text: string;
}

/**
 * A group of sections sized to fit comfortably in one LLM call.
 *
 * A chunk is an LLM-economics grouping, not a semantic unit: its boundaries
 * depend on where the version range starts and how large each release's notes
 * are, so they shift between runs as new releases appear. The `sections` a
 * chunk was packed from are the stable per-release units — anything that must
 * survive across runs (the extraction cache) is keyed on sections, never on
 * chunks or chunk text.
 */
export interface ChangelogChunk {
  text: string;
  /** Versions covered by this chunk, in document order */
  versions: string[];
  /**
   * The sections this chunk was packed from, in document order (newest first),
   * with their full untruncated text. Oversized sections are truncated in
   * `text` for the LLM call, but deterministically (a pure function of the
   * section text), so hashing the untruncated section still keys the cache
   * correctly.
   */
  sections: ChangelogSection[];
}

export interface ChunkSectionsResult {
  chunks: ChangelogChunk[];
  /** Oldest chunks dropped when the changelog exceeded maxChunks */
  omittedChunkCount: number;
  /**
   * The sections inside the dropped chunks, newest first. Dropped sections are
   * not necessarily gone: the summarizer still serves them from the extraction
   * cache when it can (see llm-summarizer.ts) — the cap bounds fresh LLM
   * spend, not what a cache hit may contribute.
   */
  omittedSections: ChangelogSection[];
}

/**
 * Bullet lines that are pure dependency version bumps (dependabot/renovate style).
 * These carry no information beyond the bump itself.
 */
const DEPENDENCY_BUMP_PATTERNS: RegExp[] = [
  /^[-*•]\s*(?:\w+\(deps[^)]*\):\s*)?bumps?\s+\S+\s+from\s+\S+\s+to\s+\S+/i,
  /^[-*•]\s*(?:\w+\(deps[^)]*\):\s*)?update\s+dependency\s+\S+\s+to\s+/i,
  /^[-*•]\s*(?:\w+\(deps[^)]*\):\s*)?update\s+\S+\s+monorepo\s+to\s+/i,
];

/**
 * Bullet lines for conventional-commit types with no user-facing impact.
 * A `!` before the colon marks a breaking change, so those never match.
 */
const NON_USER_FACING_COMMIT_PATTERN =
  /^[-*•]\s*(?:docs?|chore|ci|tests?|style|build|refactor)(?:\([^)]*\))?:\s/i;

function isNoiseLine(trimmedLine: string): boolean {
  if (/^\*{0,2}full changelog\*{0,2}[:\s]/i.test(trimmedLine)) return true;
  if (DEPENDENCY_BUMP_PATTERNS.some(pattern => pattern.test(trimmedLine))) return true;
  if (NON_USER_FACING_COMMIT_PATTERN.test(trimmedLine)) return true;
  return false;
}

/**
 * Strips changelog noise before LLM processing: HTML comments, images,
 * markdown link URLs, "New Contributors" sections, "Full Changelog" links,
 * dependency-bump bullets, non-user-facing conventional commits, and
 * "by @user in <PR>" attributions. Reduces tokens and distraction.
 */
export function cleanChangelog(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n');
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  // Markdown images, then links collapsed to their text
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');

  const kept: string[] = [];
  let skippingContributors = false;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();

    if (skippingContributors) {
      if (/^#{1,6}\s/.test(trimmed) || /^-{3,}$/.test(trimmed)) {
        skippingContributors = false;
      } else {
        continue;
      }
    }

    if (/^#{1,6}\s*new contributors\s*$/i.test(trimmed)) {
      skippingContributors = true;
      continue;
    }

    if (isNoiseLine(trimmed)) continue;

    kept.push(
      line
        .replace(/\s+by\s+@[\w[\]-]+(?:\s+in\s+\S+)?\s*$/i, '')
        .replace(/\s+in\s+https?:\/\/\S+\s*$/i, '')
    );
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const DEFAULT_MAX_CHUNK_CHARS = 8000;

/**
 * True when chunkSections will truncate this section rather than pack it
 * whole: a single release's notes larger than one chunk are cut at the chunk
 * limit and the remainder is dropped (never split across chunks). Exposed so
 * the summarizer can report which releases were only partially read — the
 * '[... truncated ...]' marker tells the model, but only coverage tells the
 * user.
 */
export function sectionExceedsChunk(
  section: ChangelogSection,
  maxChunkChars: number = DEFAULT_MAX_CHUNK_CHARS
): boolean {
  return section.text.length > maxChunkChars;
}

function parseVersionHeader(
  headerText: string
): { version: string; packageName: string | null } | null {
  const match = headerText.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/);
  if (!match || match.index === undefined) return null;
  const version = parse(match[1])?.version ?? match[1];
  // "name@version" scopes the release to a package (monorepo release tags)
  const scope = headerText.slice(0, match.index).match(/(@[\w.-]+\/[\w.-]+|[\w.-]+)@$/);
  return { version, packageName: scope ? scope[1] : null };
}

/**
 * Splits a changelog into per-release sections. A new section starts at any
 * markdown header containing a version (e.g. "## v4.2.0", "## foo@4.2.0",
 * "## [4.2.0] - 2024-01-01") or at a horizontal rule between releases.
 * Headers without versions (e.g. "### Bug Fixes") stay within their section.
 */
export function splitIntoSections(changelog: string): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let currentLines: string[] = [];
  let currentVersion: string | null = null;
  let currentPackageName: string | null = null;

  const flush = () => {
    const text = currentLines.join('\n').trim();
    if (text) sections.push({ version: currentVersion, packageName: currentPackageName, text });
    currentLines = [];
  };

  for (const line of changelog.split('\n')) {
    const trimmed = line.trim();

    if (/^-{3,}$/.test(trimmed)) {
      flush();
      currentVersion = null;
      currentPackageName = null;
      continue;
    }

    const headerMatch = trimmed.match(/^#{1,6}\s+(.*)$/);
    if (headerMatch) {
      const header = parseVersionHeader(headerMatch[1]);
      if (header) {
        flush();
        currentVersion = header.version;
        currentPackageName = header.packageName;
      }
    }

    currentLines.push(line);
  }
  flush();

  return sections;
}

/**
 * Drops sections that belong to a different package or a different
 * version range. Release bodies sometimes embed another package's notes under
 * a version-bearing header (facebook/react's v19.2.0 notes contain
 * "## eslint-plugin-react-hooks@6.1.0").
 *
 * We check for a mismatched package name, then additionally do a best-effort
 * range check, which catches anything for an obviously wrong version number,
 * i.e. it falls outside the range of what versions we're summarizing from and to
 */
export function dropForeignSections(
  sections: ChangelogSection[],
  packageName: string,
  currentVersion: string,
  latestVersion: string
): ChangelogSection[] {
  const ownSections = sections.filter(
    section => !section.packageName || section.packageName === packageName
  );

  const current = parse(extractMinVersion(currentVersion));
  const latest = parse(latestVersion);
  if (!current || !latest) return ownSections;

  // true / false / null = in range / out of range / no judgeable version
  const inRange = (section: ChangelogSection): boolean | null => {
    const version = section.version ? parse(section.version) : null;
    if (!version) return null;
    return version.compare(current) > 0 && version.compare(latest) <= 0;
  };

  if (!ownSections.some(section => inRange(section) === true)) return ownSections;
  return ownSections.filter(section => inRange(section) !== false);
}

/**
 * Packs consecutive sections into chunks of at most maxChunkChars. If the
 * result exceeds maxChunks, keeps only the newest chunks (changelogs list
 * newest releases first): the oldest changes in a long range are the most
 * likely to have been superseded, reverted, or otherwise made irrelevant by
 * the time of the latest version.
 */
export function chunkSections(
  sections: ChangelogSection[],
  options: { maxChunkChars?: number; maxChunks?: number } = {}
): ChunkSectionsResult {
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const maxChunks = options.maxChunks ?? 8;

  const chunks: ChangelogChunk[] = [];
  let bufferTexts: string[] = [];
  let bufferVersions: string[] = [];
  let bufferSections: ChangelogSection[] = [];
  let bufferLength = 0;

  const flush = () => {
    if (bufferTexts.length === 0) return;
    chunks.push({ text: bufferTexts.join('\n\n'), versions: bufferVersions, sections: bufferSections });
    bufferTexts = [];
    bufferVersions = [];
    bufferSections = [];
    bufferLength = 0;
  };

  for (const section of sections) {
    let text = section.text;
    if (sectionExceedsChunk(section, maxChunkChars)) {
      text = text.slice(0, maxChunkChars) + '\n[... truncated ...]';
    }
    if (bufferTexts.length > 0 && bufferLength + text.length > maxChunkChars) {
      flush();
    }
    bufferTexts.push(text);
    if (section.version) bufferVersions.push(section.version);
    bufferSections.push(section);
    bufferLength += text.length + 2;
  }
  flush();

  if (chunks.length <= maxChunks) {
    return { chunks, omittedChunkCount: 0, omittedSections: [] };
  }

  return {
    chunks: chunks.slice(0, maxChunks),
    omittedChunkCount: chunks.length - maxChunks,
    omittedSections: chunks.slice(maxChunks).flatMap(chunk => chunk.sections),
  };
}
