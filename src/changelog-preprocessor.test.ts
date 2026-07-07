import { describe, it, expect } from 'vitest';
import {
  cleanChangelog,
  splitIntoSections,
  dropForeignSections,
  chunkSections,
} from './changelog-preprocessor.js';
import type { ChangelogSection } from './changelog-preprocessor.js';

describe('cleanChangelog', () => {
  it('strips HTML comments', () => {
    const result = cleanChangelog('Before\n<!-- release-bot: ignore\nthis -->\nAfter');
    expect(result).toBe('Before\n\nAfter');
  });

  it('collapses markdown links to their text', () => {
    const result = cleanChangelog('- Fixed parsing in [foo-parser](https://github.com/x/y/pull/12)');
    expect(result).toBe('- Fixed parsing in foo-parser');
  });

  it('removes markdown images', () => {
    const result = cleanChangelog('![badge](https://img.shields.io/foo)\nReal content');
    expect(result).toBe('Real content');
  });

  it('removes Full Changelog links', () => {
    const result = cleanChangelog('- A real change\n**Full Changelog**: https://github.com/x/y/compare/v1...v2');
    expect(result).toBe('- A real change');
  });

  it('removes New Contributors sections up to the next header', () => {
    const input = [
      '## v2.0.0',
      '- A real change',
      '## New Contributors',
      '* @someone made their first contribution',
      '## v1.9.0',
      '- Another change',
    ].join('\n');
    const result = cleanChangelog(input);
    expect(result).not.toContain('first contribution');
    expect(result).toContain('- A real change');
    expect(result).toContain('- Another change');
  });

  it('removes dependabot-style bump bullets', () => {
    const input = [
      '- Bump eslint from 8.0.0 to 9.0.0',
      '* chore(deps): bump lodash from 4.17.20 to 4.17.21',
      '- A real change',
    ].join('\n');
    expect(cleanChangelog(input)).toBe('- A real change');
  });

  it('removes renovate-style dependency update bullets', () => {
    const input = [
      '- fix(deps): update dependency typescript to v5',
      '- chore(deps): update babel monorepo to v7.24.0',
      '- A real change',
    ].join('\n');
    expect(cleanChangelog(input)).toBe('- A real change');
  });

  it('removes non-user-facing conventional commit bullets', () => {
    const input = [
      '- docs: update README',
      '- chore: tidy build scripts',
      '- ci(release): fix workflow',
      '- refactor(core): simplify internals',
      '- fix: a real bug fix',
      '- feat: a real feature',
    ].join('\n');
    const result = cleanChangelog(input);
    expect(result).toBe('- fix: a real bug fix\n- feat: a real feature');
  });

  it('keeps breaking conventional commits marked with !', () => {
    const result = cleanChangelog('- chore!: drop Node 16 support');
    expect(result).toBe('- chore!: drop Node 16 support');
  });

  it('strips "by @user in <url>" attributions', () => {
    const result = cleanChangelog('- Fix crash on empty input by @someone in https://github.com/x/y/pull/5');
    expect(result).toBe('- Fix crash on empty input');
  });

  it('collapses runs of blank lines', () => {
    const result = cleanChangelog('a\n\n\n\n\nb');
    expect(result).toBe('a\n\nb');
  });
});

describe('splitIntoSections', () => {
  it('splits GitHub releases format (## tag headers with --- separators)', () => {
    const input = [
      '## v2.0.0',
      '',
      '- Big change',
      '',
      '---',
      '',
      '## v1.9.0',
      '',
      '- Small change',
    ].join('\n');

    const sections = splitIntoSections(input);
    expect(sections).toHaveLength(2);
    expect(sections[0].version).toBe('2.0.0');
    expect(sections[0].text).toContain('Big change');
    expect(sections[1].version).toBe('1.9.0');
    expect(sections[1].text).toContain('Small change');
  });

  it('splits monorepo-scoped release tags', () => {
    const input = '## @scope/pkg@3.1.0\n- Change A\n\n---\n\n## @scope/pkg@3.0.0\n- Change B';
    const sections = splitIntoSections(input);
    expect(sections.map(s => s.version)).toEqual(['3.1.0', '3.0.0']);
  });

  it('records the package name from scoped headers, null from plain ones', () => {
    const input = [
      '## eslint-plugin-react-hooks@6.1.0',
      '- A',
      '',
      '---',
      '',
      '## @scope/pkg@3.0.0',
      '- B',
      '',
      '---',
      '',
      '## v2.0.0',
      '- C',
    ].join('\n');
    const sections = splitIntoSections(input);
    expect(sections.map(s => s.packageName)).toEqual([
      'eslint-plugin-react-hooks',
      '@scope/pkg',
      null,
    ]);
  });

  it('splits CHANGELOG.md style headers with dates', () => {
    const input = [
      '## [2.1.0] - 2024-03-01',
      '- New option',
      '## [2.0.1] - 2024-02-01',
      '- Bug fix',
    ].join('\n');

    const sections = splitIntoSections(input);
    expect(sections.map(s => s.version)).toEqual(['2.1.0', '2.0.1']);
  });

  it('keeps sub-headers without versions inside their section', () => {
    const input = [
      '## v2.0.0',
      '### Features',
      '- New thing',
      '### Bug Fixes',
      '- Fixed thing',
    ].join('\n');

    const sections = splitIntoSections(input);
    expect(sections).toHaveLength(1);
    expect(sections[0].text).toContain('New thing');
    expect(sections[0].text).toContain('Fixed thing');
  });

  it('puts content before any version header in a versionless section', () => {
    const input = '# Changelog\nIntro text\n## 1.2.0\n- A change';
    const sections = splitIntoSections(input);
    expect(sections).toHaveLength(2);
    expect(sections[0].version).toBeNull();
    expect(sections[1].version).toBe('1.2.0');
  });
});

describe('dropForeignSections', () => {
  const section = (
    version: string | null,
    packageName: string | null = null
  ): ChangelogSection => ({
    version,
    packageName,
    text: `## ${version ?? 'preamble'}\n- something`,
  });

  it("drops another package's release notes embedded inside a release body", () => {
    // facebook/react's v19.2.0 release body embeds the plugin's notes under
    // "## eslint-plugin-react-hooks@6.1.0", which splitIntoSections cuts into
    // a section of its own
    const sections = splitIntoSections(
      [
        '## v19.2.0',
        '- Added the <Activity /> API',
        '',
        '## eslint-plugin-react-hooks@6.1.0',
        '- **Breaking:** Require Node.js 18 or newer.',
        '',
        '---',
        '',
        '## react@19.1.0',
        '- Own scoped release',
      ].join('\n')
    );

    const kept = dropForeignSections(sections, 'react', '^19.0.0', '19.2.7');
    expect(kept.map(s => s.version)).toEqual(['19.2.0', '19.1.0']);
  });

  it('drops out-of-range sections when others are in range', () => {
    const kept = dropForeignSections(
      [section('19.2.0'), section('6.1.0'), section(null)],
      'react',
      '^19.0.0',
      '19.2.7'
    );
    expect(kept.map(s => s.version)).toEqual(['19.2.0', null]);
  });

  it('keeps out-of-range sections when nothing is in range (whole-changelog fallback)', () => {
    const sections = [section('0.5.0'), section('0.4.0')];
    expect(dropForeignSections(sections, 'pkg', '^1.0.0', '1.2.0')).toEqual(sections);
  });

  it('skips the range check when the endpoints do not parse', () => {
    const sections = [section('0.5.0')];
    expect(dropForeignSections(sections, 'pkg', 'garbage', '1.2.0')).toEqual(sections);
  });
});

function makeSection(version: string, bodyLength: number): ChangelogSection {
  return { version, text: `## v${version}\n${'x'.repeat(bodyLength)}` };
}

describe('chunkSections', () => {
  it('puts small sections into one chunk', () => {
    const { chunks, omittedChunkCount } = chunkSections([
      makeSection('2.0.0', 100),
      makeSection('1.9.0', 100),
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].versions).toEqual(['2.0.0', '1.9.0']);
    expect(omittedChunkCount).toBe(0);
  });

  it('starts a new chunk when maxChunkChars would be exceeded', () => {
    const { chunks } = chunkSections(
      [makeSection('3.0.0', 600), makeSection('2.0.0', 600), makeSection('1.0.0', 100)],
      { maxChunkChars: 800 }
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0].versions).toEqual(['3.0.0']);
    expect(chunks[1].versions).toEqual(['2.0.0', '1.0.0']);
  });

  it('truncates a single oversize section', () => {
    const { chunks } = chunkSections([makeSection('1.0.0', 5000)], { maxChunkChars: 1000 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text.length).toBeLessThan(1100);
    expect(chunks[0].text).toContain('[... truncated ...]');
  });

  it('drops the oldest chunks when over maxChunks, keeping the newest', () => {
    const sections = Array.from({ length: 10 }, (_, i) => makeSection(`${10 - i}.0.0`, 900));
    const { chunks, omittedChunkCount } = chunkSections(sections, { maxChunkChars: 1000, maxChunks: 4 });
    expect(chunks).toHaveLength(4);
    expect(omittedChunkCount).toBe(6);
    expect(chunks.map(c => c.versions[0])).toEqual(['10.0.0', '9.0.0', '8.0.0', '7.0.0']);
  });
});
