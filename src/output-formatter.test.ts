import { describe, it, expect } from 'vitest';
import { formatReport } from './output-formatter.js';
import type { PackageWithSummary } from './types.js';

function makePackage(overrides: Partial<PackageWithSummary> = {}): PackageWithSummary {
  return {
    name: 'left-pad',
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    semverType: 'major',
    ...overrides,
  };
}

describe('formatReport with structured changes', () => {
  it('renders items with category tags and versions, most severe first', () => {
    const report = formatReport([
      makePackage({
        changes: [
          { description: 'Added a --json flag', category: 'feature', importance: 'medium', version: null, introduced: null },
          { description: 'Removed the legacy API', category: 'breaking', importance: 'high', version: '2.0.0', introduced: null },
        ],
      }),
    ]);

    expect(report).toContain('[BREAKING] Removed the legacy API (v2.0.0)');
    expect(report).toContain('[FEATURE] Added a --json flag');
    expect(report.indexOf('Removed the legacy API')).toBeLessThan(report.indexOf('Added a --json flag'));
  });

  it('renders a message for empty changes (LLM found nothing notable)', () => {
    const report = formatReport([makePackage({ changes: [] })]);
    expect(report).toContain('No notable changes in this upgrade');
  });

  it('still renders legacy string summaries', () => {
    const report = formatReport([
      makePackage({ summary: '- [BREAKING] Old style summary line' }),
    ]);
    expect(report).toContain('Old style summary line');
  });

  it('warns when extraction partially failed', () => {
    const report = formatReport([
      makePackage({
        changes: [{ description: 'A change', category: 'feature', importance: 'medium', version: null, introduced: null }],
        coverage: { totalChunks: 8, failedChunks: 2, oldestVersionConsidered: '1.2.0', clampedByLookback: false, truncatedVersions: [] },
      }),
    ]);
    expect(report).toContain('Partial summary: 2 of 8 parts of the changelog failed to summarize');
    expect(report).not.toContain('Only looked as far back as');
  });

  it('warns with the lookback boundary version when clamped by max-lookback', () => {
    const report = formatReport([
      makePackage({
        changes: [{ description: 'A change', category: 'feature', importance: 'medium', version: null, introduced: null }],
        coverage: { totalChunks: 8, failedChunks: 0, oldestVersionConsidered: '4.74.0', clampedByLookback: true, truncatedVersions: [] },
      }),
    ]);
    expect(report).toContain('Only looked as far back as v4.74.0');
    expect(report).toContain('--max-lookback');
    expect(report).not.toContain('Partial summary');
  });

  it('warns which releases had oversized notes that were only partially read', () => {
    const report = formatReport([
      makePackage({
        changes: [{ description: 'A change', category: 'feature', importance: 'medium', version: null, introduced: null }],
        coverage: { totalChunks: 2, failedChunks: 0, oldestVersionConsidered: '1.1.0', clampedByLookback: false, truncatedVersions: ['2.0.0', '1.5.0'] },
      }),
    ]);
    expect(report).toContain('Release notes too large to read fully: v2.0.0, v1.5.0');
  });

  it('still warns about truncation when the oversized section had no version', () => {
    const report = formatReport([
      makePackage({
        changes: [{ description: 'A change', category: 'feature', importance: 'medium', version: null, introduced: null }],
        coverage: { totalChunks: 2, failedChunks: 0, oldestVersionConsidered: '1.1.0', clampedByLookback: false, truncatedVersions: [null] },
      }),
    ]);
    expect(report).toContain('Release notes too large to read fully: part of the changelog');
  });

  it('shows no coverage warnings for a complete summary', () => {
    const report = formatReport([
      makePackage({
        changes: [{ description: 'A change', category: 'feature', importance: 'medium', version: null, introduced: null }],
        coverage: { totalChunks: 2, failedChunks: 0, oldestVersionConsidered: '1.1.0', clampedByLookback: false, truncatedVersions: [] },
      }),
    ]);
    expect(report).not.toContain('Partial summary');
    expect(report).not.toContain('Only looked as far back as');
    expect(report).not.toContain('too large to read fully');
  });

  it('skips up-to-date packages', () => {
    const report = formatReport([
      makePackage({ currentVersion: '2.0.0', latestVersion: '2.0.0' }),
    ]);
    expect(report).toContain('up to date');
  });
});
