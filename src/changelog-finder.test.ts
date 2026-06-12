import { describe, it, expect } from 'vitest';
import { parseReleaseTag, filterChangelogRange } from './changelog-finder.js';
import type { GitHubRelease } from './types.js';

describe('parseReleaseTag', () => {
  it('parses plain version numbers', () => {
    expect(parseReleaseTag('4.0.0')).toEqual({
      packageName: null,
      version: '4.0.0',
    });
  });

  it('parses version numbers with v prefix', () => {
    expect(parseReleaseTag('v4.0.0')).toEqual({
      packageName: null,
      version: '4.0.0',
    });
  });

  it('parses unscoped package@version format', () => {
    expect(parseReleaseTag('foo@4.0.0')).toEqual({
      packageName: 'foo',
      version: '4.0.0',
    });
  });

  it('parses unscoped package@version with v prefix on version', () => {
    expect(parseReleaseTag('foo@v4.0.0')).toEqual({
      packageName: 'foo',
      version: '4.0.0',
    });
  });

  it('parses scoped package@version format', () => {
    expect(parseReleaseTag('@scope/foo@4.0.0')).toEqual({
      packageName: '@scope/foo',
      version: '4.0.0',
    });
  });

  it('parses scoped package@version with v prefix on version', () => {
    expect(parseReleaseTag('@scope/foo@v4.0.0')).toEqual({
      packageName: '@scope/foo',
      version: '4.0.0',
    });
  });

  it('handles prerelease versions', () => {
    expect(parseReleaseTag('foo@4.0.0-beta.1')).toEqual({
      packageName: 'foo',
      version: '4.0.0-beta.1',
    });
  });

  it('handles package names with hyphens', () => {
    expect(parseReleaseTag('my-package@1.2.3')).toEqual({
      packageName: 'my-package',
      version: '1.2.3',
    });
  });
});

describe('filterChangelogRange', () => {
  describe('with releases (isReleases=true)', () => {
    const makeRelease = (tagName: string, body = 'Release notes'): GitHubRelease => ({
      tag_name: tagName,
      body,
    });

    it('filters releases by version range', () => {
      const releases = [
        makeRelease('v5.0.0'),
        makeRelease('v4.0.0'),
        makeRelease('v3.0.0'),
        makeRelease('v2.0.0'),
        makeRelease('v1.0.0'),
      ];

      const result = filterChangelogRange(releases, '2.0.0', '4.0.0', true);

      expect(result).toEqual([
        makeRelease('v4.0.0'),
        makeRelease('v3.0.0'),
      ]);
    });

    it('excludes releases outside version range', () => {
      const releases = [
        makeRelease('v2.0.0'),
        makeRelease('v1.5.0'),
        makeRelease('v1.0.0'),
      ];

      const result = filterChangelogRange(releases, '1.5.0', '2.0.0', true);

      expect(result).toEqual([makeRelease('v2.0.0')]);
    });

    it('returns empty array when no releases in range', () => {
      const releases = [
        makeRelease('v1.0.0'),
        makeRelease('v0.9.0'),
      ];

      const result = filterChangelogRange(releases, '2.0.0', '3.0.0', true);

      expect(result).toEqual([]);
    });

    describe('monorepo support', () => {
      it('filters releases by package name when release has package prefix', () => {
        const releases = [
          makeRelease('foo@4.0.0', 'foo release'),
          makeRelease('bar@4.0.0', 'bar release'),
          makeRelease('baz@4.0.0', 'baz release'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, 'foo');

        expect(result).toEqual([makeRelease('foo@4.0.0', 'foo release')]);
      });

      it('includes releases without package prefix (tentative matching)', () => {
        const releases = [
          makeRelease('v4.0.0', 'generic release'),
          makeRelease('foo@4.0.0', 'foo release'),
          makeRelease('bar@4.0.0', 'bar release'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, 'foo');

        expect(result).toEqual([
          makeRelease('v4.0.0', 'generic release'),
          makeRelease('foo@4.0.0', 'foo release'),
        ]);
      });

      it('includes all version-only releases when no packageName provided', () => {
        const releases = [
          makeRelease('v4.0.0', 'generic release'),
          makeRelease('4.0.0', 'another generic'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, null);

        expect(result).toEqual([
          makeRelease('v4.0.0', 'generic release'),
          makeRelease('4.0.0', 'another generic'),
        ]);
      });

      it('excludes all package-prefixed releases when no packageName provided', () => {
        const releases = [
          makeRelease('v4.0.0', 'generic release'),
          makeRelease('foo@4.0.0', 'foo release'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, null);

        expect(result).toEqual([makeRelease('v4.0.0', 'generic release')]);
      });

      it('handles scoped packages in monorepos', () => {
        const releases = [
          makeRelease('@myorg/foo@4.0.0', 'scoped foo release'),
          makeRelease('@myorg/bar@4.0.0', 'scoped bar release'),
          makeRelease('v4.0.0', 'root release'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, '@myorg/foo');

        expect(result).toEqual([
          makeRelease('@myorg/foo@4.0.0', 'scoped foo release'),
          makeRelease('v4.0.0', 'root release'),
        ]);
      });

      it('combines version range and package name filtering', () => {
        const releases = [
          makeRelease('foo@5.0.0'),
          makeRelease('foo@4.0.0'),
          makeRelease('foo@3.0.0'),
          makeRelease('bar@4.0.0'),
          makeRelease('v4.0.0'),
        ];

        const result = filterChangelogRange(releases, '3.0.0', '4.0.0', true, 'foo');

        // Should include foo@4.0.0 (matches package and version)
        // Should include v4.0.0 (no package prefix, tentative match)
        // Should NOT include foo@5.0.0 (out of version range)
        // Should NOT include foo@3.0.0 (at current version, not greater)
        // Should NOT include bar@4.0.0 (different package)
        expect(result).toEqual([
          makeRelease('foo@4.0.0'),
          makeRelease('v4.0.0'),
        ]);
      });
    });

    it('handles releases with missing tag_name', () => {
      const releases = [
        makeRelease('v4.0.0'),
        { body: 'no tag' } as GitHubRelease,
        makeRelease('v3.0.0'),
      ];

      const result = filterChangelogRange(releases, '2.0.0', '4.0.0', true);

      expect(result).toEqual([
        makeRelease('v4.0.0'),
        makeRelease('v3.0.0'),
      ]);
    });

    it('handles invalid version strings gracefully', () => {
      const releases = [
        makeRelease('v4.0.0'),
        makeRelease('invalid-version'),
        makeRelease('v3.0.0'),
      ];

      const result = filterChangelogRange(releases, '2.0.0', '4.0.0', true);

      expect(result).toEqual([
        makeRelease('v4.0.0'),
        makeRelease('v3.0.0'),
      ]);
    });
  });

  describe('with changelog content (isReleases=false)', () => {
    it('extracts sections between version headers', () => {
      const changelog = `# Changelog

## 4.0.0
- Breaking change

## 3.0.0
- New feature

## 2.0.0
- Bug fix

## 1.0.0
- Initial release`;

      const result = filterChangelogRange(changelog, '2.0.0', '4.0.0', false);

      expect(result).toContain('## 4.0.0');
      expect(result).toContain('## 3.0.0');
      expect(result).not.toContain('## 2.0.0');
      expect(result).not.toContain('## 1.0.0');
    });

    it('returns full content when no versions can be parsed', () => {
      const changelog = 'Some changelog without versions';

      const result = filterChangelogRange(changelog, '1.0.0', '2.0.0', false);

      expect(result).toBe(changelog);
    });
  });

  describe('edge cases', () => {
    it('returns null for null content', () => {
      const result = filterChangelogRange(null as unknown as string, '1.0.0', '2.0.0', false);
      expect(result).toBeNull();
    });

    it('returns content when currentVersion cannot be parsed', () => {
      const releases = [makeRelease('v4.0.0')];
      const result = filterChangelogRange(releases, 'invalid', '4.0.0', true);
      expect(result).toEqual(releases);

      function makeRelease(tag: string): GitHubRelease {
        return { tag_name: tag, body: 'notes' };
      }
    });

    it('returns content when latestVersion cannot be parsed', () => {
      const releases = [makeRelease('v4.0.0')];
      const result = filterChangelogRange(releases, '3.0.0', 'invalid', true);
      expect(result).toEqual(releases);

      function makeRelease(tag: string): GitHubRelease {
        return { tag_name: tag, body: 'notes' };
      }
    });

    it('handles version ranges like ^1.0.0', () => {
      const releases = [
        makeRelease('v2.0.0'),
        makeRelease('v1.5.0'),
        makeRelease('v1.0.0'),
      ];

      const result = filterChangelogRange(releases, '^1.0.0', '2.0.0', true);

      // extractMinVersion should handle ^1.0.0 -> 1.0.0
      expect(result).toEqual([
        makeRelease('v2.0.0'),
        makeRelease('v1.5.0'),
      ]);

      function makeRelease(tag: string): GitHubRelease {
        return { tag_name: tag, body: 'notes' };
      }
    });
  });
});
