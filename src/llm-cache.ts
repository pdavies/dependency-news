import { createHash } from 'crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { parse } from 'semver';
import { coerceChangeItems } from './structured-summary.js';
import type { ChangelogChunk, ChangelogSection } from './changelog-preprocessor.js';
import type { ChangeItem } from './types.js';
import type { DebugLogger, ScopedDebugLogger } from './debug-logger.js';

/**
 * On-disk cache for LLM extraction results.
 *
 * ## Why the cache unit is a RELEASE, not a chunk
 *
 * Extraction calls take chunks — several releases packed to ~8k chars,
 * anchored at the newest end of the version range. Chunk boundaries therefore
 * shift on every run: a new release prepends text and re-phases every boundary
 * below it, and upgrading moves the other end of the window. A cache keyed on
 * chunks (their text or their version span) would miss almost every run.
 *
 * A release's notes, by contrast, are immutable once published, and each
 * extracted ChangeItem carries the `version` it shipped in. So the cache
 * stores one entry per (package, release): chunk results are attributed back
 * to the releases they came from on write (see attributeItemsToSections), and
 * on read each release is looked up individually — whole chunks never touch
 * the cache. This makes hits independent of how any particular run happened
 * to phase its chunks.
 *
 * This only works because the extraction prompt is range-independent (it must
 * not mention the upgrade endpoints): an entry extracted during a 1.0→1.6 run
 * has to be equally valid when a later 1.1→1.7 run wants the same release.
 *
 * ## Invalidation
 *
 * Two mechanisms, deliberately different:
 * - Content: each entry records a hash of the cleaned section text it was
 *   extracted from, checked on read. Edited release notes — and changes to the
 *   preprocessing that produces the section text — invalidate automatically.
 * - Prompt: changes to what the LLM is asked (prompt wording, response schema)
 *   don't change the input text, so they need the manual
 *   EXTRACTION_PROMPT_VERSION bump below. Old-version trees are deleted the
 *   next time the cache is opened; they can never be read again.
 *
 * ## Layout (hackable by design)
 *
 *   ~/.dependency-news/cache/extract/v1/<model>/<package>/<version>.json
 *
 * One human-readable JSON file per release. Delete a file or directory to
 * force re-extraction; edit a file's `items` to override what the LLM said
 * (edits survive because the hash covers the changelog text, not the items;
 * hand-edited items are re-coerced on read so malformed edits degrade rather
 * than break). The stage segment ('extract') leaves room for a future
 * 'reduce' cache to sit alongside without either knowing about the other.
 */

/**
 * Version of the extraction "contract": the extraction user prompt, the
 * extraction system prompt (both in llm-summarizer.ts), and
 * CHANGES_RESPONSE_SCHEMA (structured-summary.ts). Bump this when any of them
 * changes in a way that alters what a cached result would contain. Changes to
 * changelog *preprocessing* don't need a bump — they change the section text
 * and are caught by the per-entry content hash.
 */
export const EXTRACTION_PROMPT_VERSION = 1;

export interface ExtractionCacheStats {
  hits: number;
  misses: number;
  writes: number;
}

/**
 * A cache of extraction results keyed by (package, release version, section
 * text). `get` returns null on a miss; an empty array is a real hit meaning
 * "this release was extracted and contained no user-facing changes" — caching
 * that is what stops empty releases being re-extracted forever.
 */
export interface ExtractionCache {
  get(packageName: string, version: string, sectionText: string): ChangeItem[] | null;
  set(packageName: string, version: string, sectionText: string, items: ChangeItem[]): void;
  stats(): ExtractionCacheStats;
}

/** Default cache root, shared across projects (same upgrade in two repos pays once). */
export function defaultCacheRoot(): string {
  return join(homedir(), '.dependency-news', 'cache');
}

/** The section-text hash stored in each entry and checked on read. */
function hashSectionText(sectionText: string): string {
  // Truncated to keep entries tidy; this is a validity check, not an address,
  // so collision resistance far beyond accidental is wasted.
  return createHash('sha256').update(sectionText, 'utf-8').digest('hex').slice(0, 16);
}

/** Model names become a path segment; keep anything path-hostile out. */
function sanitizePathSegment(segment: string): string {
  return segment.replace(/[^A-Za-z0-9@._-]/g, '_');
}

/**
 * Deletes cache trees written under other prompt versions. Entries under an
 * old version can never be read again (the version is a path segment), so
 * they are pure litter. Only directories matching v<digits> are touched —
 * anything else in the tree is assumed to be the user's.
 */
function removeStalePromptVersions(stageDir: string, currentVersionDir: string, log: ScopedDebugLogger | undefined): void {
  let entries: string[];
  try {
    entries = readdirSync(stageDir);
  } catch {
    return; // Stage dir doesn't exist yet — nothing stale.
  }
  for (const entry of entries) {
    if (!/^v\d+$/.test(entry) || entry === currentVersionDir) continue;
    try {
      rmSync(join(stageDir, entry), { recursive: true, force: true });
      log?.log('', `deleted stale prompt-version tree ${entry}`);
    } catch {
      // Best effort; a leftover stale tree is harmless.
    }
  }
}

export interface OpenExtractionCacheOptions {
  /** Model the entries were produced by; part of the cache key (path). */
  model: string;
  /** Cache root directory; defaults to ~/.dependency-news/cache. */
  root?: string;
  /** Optional diagnostic sink; the cache logs on its own 'cache' channel. */
  debug?: DebugLogger;
}

/**
 * Opens the extraction cache. All I/O is best-effort: a read error is a miss,
 * a write error is skipped, and neither ever affects summarization results —
 * a broken cache degrades to the uncached behaviour.
 */
export function openExtractionCache(options: OpenExtractionCacheOptions): ExtractionCache {
  const log = options.debug?.scope('cache');
  const stageDir = join(options.root ?? defaultCacheRoot(), 'extract');
  const versionDir = `v${EXTRACTION_PROMPT_VERSION}`;
  removeStalePromptVersions(stageDir, versionDir, log);
  const baseDir = join(stageDir, versionDir, sanitizePathSegment(options.model));

  const stats: ExtractionCacheStats = { hits: 0, misses: 0, writes: 0 };

  // Scoped package names (@scope/name) contain a slash and simply nest one
  // directory deeper — no escaping needed.
  const entryPath = (packageName: string, version: string): string =>
    join(baseDir, packageName, `${sanitizePathSegment(version)}.json`);

  return {
    get(packageName, version, sectionText) {
      try {
        const raw = readFileSync(entryPath(packageName, version), 'utf-8');
        const entry = JSON.parse(raw) as Record<string, unknown>;
        if (entry.sectionHash !== hashSectionText(sectionText)) {
          // The release notes (or the preprocessing that cleans them) changed
          // since this was written — the entry describes text we no longer have.
          stats.misses++;
          log?.log(packageName, `stale entry for ${version} (section text changed) — miss`);
          return null;
        }
        // Re-coerce on read: entries are hand-editable, so treat the file's
        // items with the same leniency as a live LLM response.
        const items = Array.isArray(entry.items) ? coerceChangeItems(entry.items) : [];
        stats.hits++;
        log?.log(packageName, `hit for ${version} (${items.length} item(s))`);
        return items;
      } catch {
        stats.misses++;
        return null;
      }
    },

    set(packageName, version, sectionText, items) {
      const path = entryPath(packageName, version);
      try {
        mkdirSync(dirname(path), { recursive: true });
        // Path fields are repeated inside the entry so a file stays
        // self-describing when copied or pasted out of the tree.
        const entry = {
          package: packageName,
          version,
          model: options.model,
          promptVersion: EXTRACTION_PROMPT_VERSION,
          sectionHash: hashSectionText(sectionText),
          extractedAt: new Date().toISOString(),
          items,
        };
        // Write-then-rename so a concurrent run never reads a half-written file.
        const tmpPath = `${path}.${process.pid}.tmp`;
        writeFileSync(tmpPath, JSON.stringify(entry, null, 2) + '\n', 'utf-8');
        renameSync(tmpPath, path);
        stats.writes++;
        log?.log(packageName, `wrote ${version} (${items.length} item(s))`);
      } catch (error) {
        log?.log(packageName, `failed to write ${version}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    stats: () => ({ ...stats }),
  };
}

/** Canonical form for version matching: semver-normalized when parseable. */
function canonicalVersion(version: string): string {
  return parse(version)?.version ?? version;
}

/**
 * Attributes a chunk's extracted items back to the releases (sections) the
 * chunk was packed from, so each release can be cached individually. This is
 * the write-side half of the release-vs-chunk mismatch: the LLM saw several
 * releases in one call, but the cache needs to know which item belongs to
 * which release, and it trusts the `version` field the model transcribed onto
 * each item.
 *
 * Rules, in order of preference:
 * - An item whose `version` matches a section in the chunk files under that
 *   section.
 * - An item with no version, or a version matching nothing in the chunk
 *   (mis-transcription), files under the chunk's NEWEST versioned section.
 *   This is the conservative direction: the item is over-reported to future
 *   runs (its own `version` field is stored untouched, so downstream logic
 *   still sees whatever the model said) rather than silently lost. Filing it
 *   nowhere would drop it from every warm run; guessing an older section
 *   risks it falling out of a narrowed window it actually belongs in.
 * - Sections that share a version with another section in the chunk (seen in
 *   malformed changelogs) are not cached at all, and neither are items
 *   matching that version — attribution is ambiguous, and a wrong guess would
 *   be served forever.
 * - Versionless sections are never cached (there is no stable key to file
 *   them under); their items either matched a versioned section via the
 *   item's own `version` or fall to the newest-section rule.
 *
 * Returns one entry per cacheable section, INCLUDING sections that ended up
 * with zero items — an empty result must be cached too, or empty releases
 * would be re-extracted on every run.
 *
 * Only ever call this with a chunk whose extraction succeeded: a failed chunk
 * writes nothing and is simply retried next run.
 */
export function attributeItemsToSections(
  chunk: ChangelogChunk,
  items: ChangeItem[]
): Array<{ section: ChangelogSection; items: ChangeItem[] }> {
  const buckets = new Map<string, { section: ChangelogSection; items: ChangeItem[] }>();
  const ambiguousVersions = new Set<string>();

  for (const section of chunk.sections) {
    if (!section.version) continue;
    const key = canonicalVersion(section.version);
    if (buckets.has(key)) {
      buckets.delete(key);
      ambiguousVersions.add(key);
    } else if (!ambiguousVersions.has(key)) {
      buckets.set(key, { section, items: [] });
    }
  }

  // Newest cacheable section: chunk sections are in document order, newest
  // first, so the first surviving bucket is the fallback target.
  const fallback = buckets.values().next().value;
  if (!fallback) return [];

  for (const item of items) {
    const key = item.version ? canonicalVersion(item.version) : null;
    if (key && ambiguousVersions.has(key)) continue;
    (key && buckets.get(key) ? buckets.get(key)! : fallback).items.push(item);
  }

  return [...buckets.values()];
}
