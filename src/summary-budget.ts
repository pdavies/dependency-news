import type { SemverType } from './types.js';

export interface SummaryBudget {
  /** Soft cap on summary items; breaking/security items always survive it */
  targetItems: number;
  /** Output token cap for the final selection LLM call */
  maxOutputTokens: number;
}

const BASE_ITEMS: Record<SemverType, number> = {
  major: 6,
  minor: 4,
  patch: 2,
  unknown: 4,
};

export const MIN_TARGET_ITEMS = 2;
export const MAX_TARGET_ITEMS = 12;

/**
 * Scales the expected summary length with the size of the upgrade: the semver
 * jump sets a base, larger changelogs and more elapsed versions add headroom,
 * and tiny changelogs are capped so a one-line release never yields a long
 * summary regardless of the version jump.
 */
export function computeSummaryBudget(input: {
  changelogChars: number;
  versionCount: number;
  semverType: SemverType;
}): SummaryBudget {
  const { changelogChars, versionCount, semverType } = input;

  const base = BASE_ITEMS[semverType] ?? BASE_ITEMS.unknown;
  const sizeBonus = Math.round(Math.log2(1 + changelogChars / 4000));
  const versionBonus = Math.min(2, Math.floor(Math.max(0, versionCount - 1) / 10));

  let targetItems = base + sizeBonus + versionBonus;
  if (changelogChars < 200) {
    targetItems = Math.min(targetItems, 2);
  } else if (changelogChars < 800) {
    targetItems = Math.min(targetItems, 3);
  } else if (changelogChars < 2000) {
    targetItems = Math.min(targetItems, 5);
  }
  targetItems = Math.max(MIN_TARGET_ITEMS, Math.min(MAX_TARGET_ITEMS, targetItems));

  return {
    targetItems,
    maxOutputTokens: 300 + targetItems * 80,
  };
}
