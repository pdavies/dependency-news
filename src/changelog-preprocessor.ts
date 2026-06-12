import { parse } from 'semver';

/**
 * A contiguous slice of a changelog, usually one release
 */
export interface ChangelogSection {
  /** Version parsed from the section's header line, if any */
  version: string | null;
  text: string;
}

/**
 * A group of sections sized to fit comfortably in one LLM call
 */
export interface ChangelogChunk {
  text: string;
  /** Versions covered by this chunk, in document order */
  versions: string[];
}

export interface ChunkSectionsResult {
  chunks: ChangelogChunk[];
  /** Oldest chunks dropped when the changelog exceeded maxChunks */
  omittedChunkCount: number;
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

function extractVersionFromHeader(headerText: string): string | null {
  const match = headerText.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/);
  if (!match) return null;
  return parse(match[1])?.version ?? match[1];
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

  const flush = () => {
    const text = currentLines.join('\n').trim();
    if (text) sections.push({ version: currentVersion, text });
    currentLines = [];
  };

  for (const line of changelog.split('\n')) {
    const trimmed = line.trim();

    if (/^-{3,}$/.test(trimmed)) {
      flush();
      currentVersion = null;
      continue;
    }

    const headerMatch = trimmed.match(/^#{1,6}\s+(.*)$/);
    if (headerMatch) {
      const version = extractVersionFromHeader(headerMatch[1]);
      if (version) {
        flush();
        currentVersion = version;
      }
    }

    currentLines.push(line);
  }
  flush();

  return sections;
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
  const maxChunkChars = options.maxChunkChars ?? 8000;
  const maxChunks = options.maxChunks ?? 8;

  const chunks: ChangelogChunk[] = [];
  let bufferTexts: string[] = [];
  let bufferVersions: string[] = [];
  let bufferLength = 0;

  const flush = () => {
    if (bufferTexts.length === 0) return;
    chunks.push({ text: bufferTexts.join('\n\n'), versions: bufferVersions });
    bufferTexts = [];
    bufferVersions = [];
    bufferLength = 0;
  };

  for (const section of sections) {
    let text = section.text;
    if (text.length > maxChunkChars) {
      text = text.slice(0, maxChunkChars) + '\n[... truncated ...]';
    }
    if (bufferTexts.length > 0 && bufferLength + text.length > maxChunkChars) {
      flush();
    }
    bufferTexts.push(text);
    if (section.version) bufferVersions.push(section.version);
    bufferLength += text.length + 2;
  }
  flush();

  if (chunks.length <= maxChunks) {
    return { chunks, omittedChunkCount: 0 };
  }

  return {
    chunks: chunks.slice(0, maxChunks),
    omittedChunkCount: chunks.length - maxChunks,
  };
}
