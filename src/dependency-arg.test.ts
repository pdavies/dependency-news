import { describe, it, expect } from 'vitest';
import { parseDependencyArg } from './dependency-arg.js';

describe('parseDependencyArg', () => {
  describe('without version', () => {
    it('parses an unscoped name', () => {
      expect(parseDependencyArg('wrangler')).toEqual({ name: 'wrangler' });
    });

    it('parses a scoped name', () => {
      expect(parseDependencyArg('@scope/pkg')).toEqual({ name: '@scope/pkg' });
    });

    it('returns just the name when an unscoped arg has a trailing @', () => {
      expect(parseDependencyArg('wrangler@')).toEqual({ name: 'wrangler' });
    });

    it('returns just the name when a scoped arg has a trailing @', () => {
      expect(parseDependencyArg('@scope/pkg@')).toEqual({ name: '@scope/pkg' });
    });

    it('treats "@something" without slash as a name', () => {
      expect(parseDependencyArg('@weird')).toEqual({ name: '@weird' });
    });
  });

  describe('with full semver versions', () => {
    it('parses unscoped name@version', () => {
      expect(parseDependencyArg('wrangler@4.42.0')).toEqual({
        name: 'wrangler',
        version: '4.42.0',
      });
    });

    it('parses scoped name@version', () => {
      expect(parseDependencyArg('@scope/pkg@1.2.3')).toEqual({
        name: '@scope/pkg',
        version: '1.2.3',
      });
    });

    it('preserves prerelease versions', () => {
      expect(parseDependencyArg('foo@4.0.0-beta.1')).toEqual({
        name: 'foo',
        version: '4.0.0-beta.1',
      });
    });
  });

  describe('with incomplete versions (normalization)', () => {
    it('normalizes major-only versions', () => {
      expect(parseDependencyArg('wrangler@4')).toEqual({
        name: 'wrangler',
        version: '4.0.0',
      });
    });

    it('normalizes major.minor versions', () => {
      expect(parseDependencyArg('wrangler@4.42')).toEqual({
        name: 'wrangler',
        version: '4.42.0',
      });
    });

    it('normalizes scoped major.minor versions', () => {
      expect(parseDependencyArg('@scope/pkg@1.2')).toEqual({
        name: '@scope/pkg',
        version: '1.2.0',
      });
    });

    it('normalizes versions with v prefix', () => {
      expect(parseDependencyArg('foo@v4.42')).toEqual({
        name: 'foo',
        version: '4.42.0',
      });
    });

    it('falls back to the raw version when it cannot be coerced', () => {
      expect(parseDependencyArg('foo@not-a-version')).toEqual({
        name: 'foo',
        version: 'not-a-version',
      });
    });
  });
});
