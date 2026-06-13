import { compare, parse } from 'semver';
import { extractMinVersion } from './version-utils.js';
import type { ChangeCategory, ChangeImportance, ChangeItem } from './types.js';

export const CHANGE_CATEGORIES = [
  'breaking',
  'security',
  'deprecation',
  'feature',
  'fix',
  'performance',
  'other',
] as const;

export const IMPORTANCE_LEVELS = ['high', 'medium', 'low'] as const;

const CATEGORY_RANK: Record<ChangeCategory, number> = {
  breaking: 0,
  security: 1,
  deprecation: 2,
  feature: 3,
  fix: 4,
  performance: 5,
  other: 6,
};

const IMPORTANCE_RANK: Record<ChangeImportance, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Strict JSON schema for OpenAI structured outputs (response_format json_schema)
 */
export const CHANGES_RESPONSE_SCHEMA = {
  name: 'changelog_summary',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            category: { type: 'string', enum: [...CHANGE_CATEGORIES] },
            importance: { type: 'string', enum: [...IMPORTANCE_LEVELS] },
            version: { type: ['string', 'null'] },
            introduced: { type: ['string', 'null'] },
          },
          required: ['description', 'category', 'importance', 'version', 'introduced'],
          additionalProperties: false,
        },
      },
    },
    required: ['changes'],
    additionalProperties: false,
  },
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function normalizeEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : null;
}

/**
 * Leniently coerces an LLM JSON response into ChangeItem[]. Accepts a bare
 * array or a {changes: [...]} / {items: [...]} wrapper. Items without a usable
 * description are dropped; unknown categories become "other" and unknown
 * importances become "medium" so a slightly-off response degrades gracefully.
 */
export function coerceChangeItems(value: unknown): ChangeItem[] {
  let list: unknown;
  if (Array.isArray(value)) {
    list = value;
  } else {
    const record = asRecord(value);
    list = record?.changes ?? record?.items;
  }
  if (!Array.isArray(list)) return [];

  const items: ChangeItem[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;

    const description = typeof record.description === 'string' ? record.description.trim() : '';
    if (!description) continue;

    const versionRaw = typeof record.version === 'string' ? record.version.trim() : '';
    const introducedRaw = typeof record.introduced === 'string' ? record.introduced.trim() : '';
    items.push({
      description,
      category: normalizeEnum(record.category, CHANGE_CATEGORIES) ?? 'other',
      importance: normalizeEnum(record.importance, IMPORTANCE_LEVELS) ?? 'medium',
      version: versionRaw ? versionRaw.replace(/^v/i, '') : null,
      introduced: introducedRaw ? introducedRaw.replace(/^v/i, '') : null,
    });
  }
  return items;
}

function dedupeKey(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function earliestVersion(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const parsedA = parse(a);
  const parsedB = parse(b);
  if (parsedA && parsedB) {
    return compare(parsedA, parsedB) <= 0 ? a : b;
  }
  return a;
}

/**
 * Merges items with effectively identical descriptions, keeping the most
 * severe category/importance and the earliest version a change shipped in.
 */
export function dedupeChangeItems(items: ChangeItem[]): ChangeItem[] {
  const byKey = new Map<string, ChangeItem>();
  for (const item of items) {
    const key = dedupeKey(item.description);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item });
      continue;
    }
    if (CATEGORY_RANK[item.category] < CATEGORY_RANK[existing.category]) {
      existing.category = item.category;
    }
    if (IMPORTANCE_RANK[item.importance] < IMPORTANCE_RANK[existing.importance]) {
      existing.importance = item.importance;
    }
    existing.version = earliestVersion(existing.version, item.version);
    existing.introduced = existing.introduced ?? item.introduced;
  }
  return [...byKey.values()];
}

/**
 * Deterministically drops fix/security items for problems that were
 * introduced within the upgrade range: a vulnerability that only ever
 * existed in 5.6.1 is invisible to a user upgrading 5.3.0 → 5.6.2. The LLM
 * only transcribes the introduction version; the interval reasoning happens
 * here because mini models apply it unreliably from prompt rules alone.
 * Items without a parseable `introduced` version are always kept.
 */
export function dropIntraRangeFixes(
  items: ChangeItem[],
  currentVersion: string,
  latestVersion: string
): ChangeItem[] {
  const current = parse(extractMinVersion(currentVersion));
  const latest = parse(latestVersion);
  if (!current || !latest) return items;

  return items.filter(item => {
    if (item.category !== 'fix' && item.category !== 'security') return true;
    if (!item.introduced) return true;
    const introduced = parse(item.introduced);
    if (!introduced) return true;
    const introducedWithinRange = introduced.compare(current) > 0 && introduced.compare(latest) <= 0;
    return !introducedWithinRange;
  });
}

/**
 * Stable sort by category severity, then importance
 */
export function sortChangeItems(items: ChangeItem[]): ChangeItem[] {
  return [...items].sort((a, b) => {
    const categoryDiff = CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category];
    if (categoryDiff !== 0) return categoryDiff;
    return IMPORTANCE_RANK[a.importance] - IMPORTANCE_RANK[b.importance];
  });
}

/**
 * Hard-enforces the item budget in code (the LLM is only softly bound to it).
 * Breaking and security items always survive; the rest fill up to targetItems.
 */
export function enforceItemBudget(items: ChangeItem[], targetItems: number): ChangeItem[] {
  const sorted = sortChangeItems(items);
  const result: ChangeItem[] = [];
  for (const item of sorted) {
    if (item.category === 'breaking' || item.category === 'security' || result.length < targetItems) {
      result.push(item);
    }
  }
  return result;
}

const TEXT_TAGS: Partial<Record<ChangeCategory, string>> = {
  breaking: '[BREAKING]',
  security: '[SECURITY]',
  deprecation: '[DEPRECATION]',
};

/**
 * Plain-text rendering of items, for consumers that want a string summary
 */
export function renderChangeItemsText(items: ChangeItem[]): string {
  return sortChangeItems(items)
    .map(item => {
      const tag = TEXT_TAGS[item.category];
      const version = item.version ? ` (v${item.version})` : '';
      return `• ${tag ? `${tag} ` : ''}${item.description}${version}`;
    })
    .join('\n');
}
