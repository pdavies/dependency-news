import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  EXTRACTION_PROMPT_VERSION,
  attributeItemsToSections,
  openExtractionCache,
} from './llm-cache.js';
import type { ChangelogChunk, ChangelogSection } from './changelog-preprocessor.js';
import type { ChangeItem } from './types.js';

function makeItem(overrides: Partial<ChangeItem> = {}): ChangeItem {
  return {
    description: 'Added a --json flag',
    category: 'feature',
    importance: 'medium',
    version: '2.0.0',
    introduced: null,
    ...overrides,
  };
}

describe('openExtractionCache', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dep-news-cache-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const open = () => openExtractionCache({ model: 'test-model', root });

  it('round-trips items keyed by package, version, and section text', () => {
    const cache = open();
    const items = [makeItem()];
    cache.set('left-pad', '2.0.0', '## v2.0.0\n- Added a --json flag', items);

    expect(open().get('left-pad', '2.0.0', '## v2.0.0\n- Added a --json flag')).toEqual(items);
  });

  it('treats an empty item list as a hit, not a miss', () => {
    // Without this, releases with no user-facing changes would be re-extracted
    // on every run
    const cache = open();
    cache.set('left-pad', '2.0.0', 'section text', []);
    expect(cache.get('left-pad', '2.0.0', 'section text')).toEqual([]);
  });

  it('misses when the section text has changed since the entry was written', () => {
    const cache = open();
    cache.set('left-pad', '2.0.0', 'original release notes', [makeItem()]);
    expect(cache.get('left-pad', '2.0.0', 'edited release notes')).toBeNull();
  });

  it('misses for entries that were never written', () => {
    expect(open().get('left-pad', '9.9.9', 'whatever')).toBeNull();
  });

  it('stores one self-describing JSON file per release, nesting scoped packages', () => {
    const cache = open();
    cache.set('@scope/pkg', '1.2.3', 'notes', [makeItem({ version: '1.2.3' })]);

    const path = join(
      root,
      'extract',
      `v${EXTRACTION_PROMPT_VERSION}`,
      'test-model',
      '@scope/pkg',
      '1.2.3.json'
    );
    const entry = JSON.parse(readFileSync(path, 'utf-8'));
    expect(entry.package).toBe('@scope/pkg');
    expect(entry.version).toBe('1.2.3');
    expect(entry.model).toBe('test-model');
    expect(entry.promptVersion).toBe(EXTRACTION_PROMPT_VERSION);
    expect(entry.items).toHaveLength(1);
  });

  it('re-coerces hand-edited items on read instead of trusting the file', () => {
    const cache = open();
    cache.set('left-pad', '2.0.0', 'notes', [makeItem()]);

    const path = join(root, 'extract', `v${EXTRACTION_PROMPT_VERSION}`, 'test-model', 'left-pad', '2.0.0.json');
    const entry = JSON.parse(readFileSync(path, 'utf-8'));
    entry.items = [
      { description: 'Hand-tuned wording', category: 'not-a-category', importance: 'high', version: 'v2.0.0' },
      { category: 'fix' }, // no description — dropped, like a bad LLM item
    ];
    writeFileSync(path, JSON.stringify(entry), 'utf-8');

    expect(cache.get('left-pad', '2.0.0', 'notes')).toEqual([
      { description: 'Hand-tuned wording', category: 'other', importance: 'high', version: '2.0.0', introduced: null },
    ]);
  });

  it('treats a corrupt entry as a miss rather than throwing', () => {
    const cache = open();
    cache.set('left-pad', '2.0.0', 'notes', [makeItem()]);
    const path = join(root, 'extract', `v${EXTRACTION_PROMPT_VERSION}`, 'test-model', 'left-pad', '2.0.0.json');
    writeFileSync(path, 'not json {', 'utf-8');

    expect(cache.get('left-pad', '2.0.0', 'notes')).toBeNull();
  });

  it('deletes trees from older prompt versions on open, leaving other dirs alone', () => {
    const staleDir = join(root, 'extract', 'v0', 'test-model', 'left-pad');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, '1.0.0.json'), '{}', 'utf-8');
    const userDir = join(root, 'extract', 'my-notes');
    mkdirSync(userDir, { recursive: true });

    open();

    expect(existsSync(join(root, 'extract', 'v0'))).toBe(false);
    expect(existsSync(userDir)).toBe(true);
  });

  it('counts hits, misses, and writes', () => {
    const cache = open();
    cache.set('left-pad', '2.0.0', 'notes', [makeItem()]);
    cache.get('left-pad', '2.0.0', 'notes');
    cache.get('left-pad', '3.0.0', 'other notes');

    expect(cache.stats()).toEqual({ hits: 1, misses: 1, writes: 1 });
  });
});

describe('attributeItemsToSections', () => {
  function section(version: string | null, text?: string): ChangelogSection {
    return { version, text: text ?? `## ${version ?? 'unversioned'}\nnotes` };
  }

  function chunk(sections: ChangelogSection[]): ChangelogChunk {
    return {
      text: sections.map(s => s.text).join('\n\n'),
      versions: sections.map(s => s.version).filter((v): v is string => v !== null),
      sections,
    };
  }

  it('files each item under the section matching its version', () => {
    const newest = section('2.1.0');
    const older = section('2.0.0');
    const result = attributeItemsToSections(chunk([newest, older]), [
      makeItem({ description: 'new thing', version: '2.1.0' }),
      makeItem({ description: 'old thing', version: '2.0.0' }),
    ]);

    expect(result).toEqual([
      { section: newest, items: [expect.objectContaining({ description: 'new thing' })] },
      { section: older, items: [expect.objectContaining({ description: 'old thing' })] },
    ]);
  });

  it('includes sections that received no items, so empty releases get cached', () => {
    const newest = section('2.1.0');
    const older = section('2.0.0');
    const result = attributeItemsToSections(chunk([newest, older]), [
      makeItem({ version: '2.1.0' }),
    ]);

    expect(result.find(entry => entry.section === older)?.items).toEqual([]);
  });

  it('files unmatched and versionless items under the newest section', () => {
    const newest = section('2.1.0');
    const older = section('2.0.0');
    const result = attributeItemsToSections(chunk([newest, older]), [
      makeItem({ description: 'no version', version: null }),
      makeItem({ description: 'mis-transcribed', version: '9.9.9' }),
    ]);

    expect(result.find(entry => entry.section === newest)?.items).toHaveLength(2);
    expect(result.find(entry => entry.section === older)?.items).toEqual([]);
  });

  it('matches versions in canonical semver form', () => {
    // semver canonicalization drops build metadata, so "2.1.0+build.5" still
    // finds the "2.1.0" section instead of falling back to the newest one
    const target = section('2.1.0');
    const result = attributeItemsToSections(chunk([section('3.0.0'), target]), [
      makeItem({ version: '2.1.0+build.5' }),
    ]);
    expect(result.find(entry => entry.section === target)?.items).toHaveLength(1);
  });

  it('refuses to cache sections that share a version, and their items', () => {
    const dupA = section('2.0.0', 'first copy');
    const dupB = section('2.0.0', 'second copy');
    const safe = section('1.9.0');
    const result = attributeItemsToSections(chunk([dupA, dupB, safe]), [
      makeItem({ description: 'ambiguous', version: '2.0.0' }),
      makeItem({ description: 'fine', version: '1.9.0' }),
    ]);

    expect(result).toEqual([
      { section: safe, items: [expect.objectContaining({ description: 'fine' })] },
    ]);
  });

  it('skips versionless sections and returns nothing for a fully versionless chunk', () => {
    const versionless = section(null);
    expect(attributeItemsToSections(chunk([versionless]), [makeItem()])).toEqual([]);
  });
});
