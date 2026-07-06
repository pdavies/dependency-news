import { describe, it, expect } from 'vitest';
import { computeSummaryBudget, MIN_TARGET_ITEMS, MAX_TARGET_ITEMS } from './summary-budget.js';

describe('computeSummaryBudget', () => {
  it('gives a tiny budget for a small patch changelog', () => {
    const { targetItems } = computeSummaryBudget({
      changelogChars: 150,
      versionCount: 1,
      semverType: 'patch',
    });
    expect(targetItems).toBe(2);
  });

  it('caps tiny changelogs even for major upgrades', () => {
    const { targetItems } = computeSummaryBudget({
      changelogChars: 300,
      versionCount: 1,
      semverType: 'major',
    });
    expect(targetItems).toBe(3);
  });

  it('gives major upgrades a bigger budget than patches at the same size', () => {
    const major = computeSummaryBudget({ changelogChars: 8000, versionCount: 5, semverType: 'major' });
    const patch = computeSummaryBudget({ changelogChars: 8000, versionCount: 5, semverType: 'patch' });
    expect(major.targetItems).toBeGreaterThan(patch.targetItems);
  });

  it('grows with changelog size', () => {
    const small = computeSummaryBudget({ changelogChars: 2000, versionCount: 3, semverType: 'minor' });
    const large = computeSummaryBudget({ changelogChars: 60000, versionCount: 3, semverType: 'minor' });
    expect(large.targetItems).toBeGreaterThan(small.targetItems);
  });

  it('grows with elapsed versions', () => {
    const few = computeSummaryBudget({ changelogChars: 10000, versionCount: 2, semverType: 'minor' });
    const many = computeSummaryBudget({ changelogChars: 10000, versionCount: 30, semverType: 'minor' });
    expect(many.targetItems).toBeGreaterThan(few.targetItems);
  });

  it('never exceeds the global bounds', () => {
    const huge = computeSummaryBudget({ changelogChars: 10_000_000, versionCount: 500, semverType: 'major' });
    expect(huge.targetItems).toBeLessThanOrEqual(MAX_TARGET_ITEMS);
    const tiny = computeSummaryBudget({ changelogChars: 0, versionCount: 1, semverType: 'patch' });
    expect(tiny.targetItems).toBeGreaterThanOrEqual(MIN_TARGET_ITEMS);
  });

  it('scales maxOutputTokens with targetItems', () => {
    const small = computeSummaryBudget({ changelogChars: 300, versionCount: 1, semverType: 'patch' });
    const large = computeSummaryBudget({ changelogChars: 60000, versionCount: 30, semverType: 'major' });
    expect(large.maxOutputTokens).toBeGreaterThan(small.maxOutputTokens);
  });
});
