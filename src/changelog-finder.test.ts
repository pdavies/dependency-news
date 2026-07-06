import { describe, it, expect } from 'vitest';
import { parseReleaseTag, filterChangelogRange, hasPagedPastCurrentVersion } from './changelog-finder.js';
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

describe('hasPagedPastCurrentVersion', () => {
  const release = (tagName: string): GitHubRelease => ({ tag_name: tagName, body: 'notes' });

  it('returns true when all target releases on the page are at or below the current version', () => {
    expect(hasPagedPastCurrentVersion([release('v1.0.0'), release('v0.9.0')], null, '1.0.0')).toBe(true);
  });

  it('returns false when all releases are newer than the current version', () => {
    expect(hasPagedPastCurrentVersion([release('v3.0.0'), release('v2.0.0')], null, '1.0.0')).toBe(false);
  });

  it('returns false for a page with no target-package releases', () => {
    expect(hasPagedPastCurrentVersion([release('bar@0.5.0')], 'foo', '1.0.0')).toBe(false);
    expect(hasPagedPastCurrentVersion([], 'foo', '1.0.0')).toBe(false);
  });

  it('is not fooled by an old-line maintenance release sharing a page with newer ones', () => {
    // e.g. wrangler@3.114.9 published between wrangler@4.16.x releases
    const page = [release('foo@4.16.1'), release('foo@3.114.9'), release('foo@4.16.0')];
    expect(hasPagedPastCurrentVersion(page, 'foo', '4.4.0')).toBe(false);
  });

  it('ignores other packages in a monorepo', () => {
    // Another package's newer release must not mask that foo is fully below current
    const page = [release('bar@9.0.0'), release('foo@0.9.0')];
    expect(hasPagedPastCurrentVersion(page, 'foo', '1.0.0')).toBe(true);
  });

  it('treats unscoped tags as the target package', () => {
    expect(hasPagedPastCurrentVersion([release('v0.9.0')], 'foo', '1.0.0')).toBe(true);
  });

  it('handles scoped packages and version ranges', () => {
    expect(hasPagedPastCurrentVersion([release('@scope/foo@1.0.0')], '@scope/foo', '^1.0.0')).toBe(true);
    expect(hasPagedPastCurrentVersion([release('@scope/foo@1.5.0')], '@scope/foo', '^1.0.0')).toBe(false);
  });

  it('returns false when the current version cannot be parsed', () => {
    expect(hasPagedPastCurrentVersion([release('v0.1.0')], null, 'garbage')).toBe(false);
  });

  it('ignores releases with unparseable tags', () => {
    expect(hasPagedPastCurrentVersion([release('nightly-build')], null, '1.0.0')).toBe(false);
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

    describe('prerelease filtering', () => {
      it('skips prerelease tags for stable-to-stable upgrades', () => {
        const releases = [
          makeRelease('v13.0.0'),
          makeRelease('v13.0.0-0'),
          makeRelease('v12.1.0'),
        ];
        const result = filterChangelogRange(releases, '12.0.0', '13.0.0', true);
        expect(result).toEqual([makeRelease('v13.0.0'), makeRelease('v12.1.0')]);
      });

      it('keeps prereleases when only prereleases exist in the range', () => {
        const releases = [makeRelease('v13.0.0-1'), makeRelease('v13.0.0-0')];
        const result = filterChangelogRange(releases, '12.0.0', '13.0.0-1', true);
        expect(result).toEqual(releases);
      });

      it('keeps prereleases when an endpoint is a prerelease', () => {
        const releases = [makeRelease('v13.0.0-1'), makeRelease('v12.1.0')];
        const result = filterChangelogRange(releases, '12.0.0-beta.1', '13.0.0-1', true);
        expect(result).toEqual(releases);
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
