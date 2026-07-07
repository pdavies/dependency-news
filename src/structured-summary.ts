import { parse } from 'semver';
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

/** Shape of an OpenAI structured-outputs json_schema definition */
export interface ResponseSchema {
  name: string;
  strict: boolean;
  schema: Record<string, unknown>;
}

/**
 * Strict JSON schema for the extraction stage (response_format json_schema).
 * Field semantics live in the `description`s, not in the prompt.
 */
export const CHANGES_RESPONSE_SCHEMA: ResponseSchema = {
  name: 'changelog_summary',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      changes: {
        type: 'array',
        description:
          'Every user-facing change in this changelog, one entry per change. Ignore anything that does not affect behaviour of the package: documentation, examples, typos, tests, CI, build or release tooling, code style, internal refactors, contributor lists. Ignore dependency bumps unless the notes say a bump changes behaviour or fixes a vulnerability.',
        items: {
          type: 'object',
          properties: {
            description: {
              type: 'string',
              description:
                'One factual sentence under 25 words naming the specific API, option, or behaviour that changed for users of the package. No marketing language or "New feature:" prefixes.',
            },
            category: {
              type: 'string',
              enum: [...CHANGE_CATEGORIES],
              description:
                'Exactly one of: breaking (flagged as breaking or clearly changes documented behaviour in a way that is likely to break existing code); security (fixes or mitigates a vulnerability); deprecation; feature (a new capability or option); fix (corrects unintended behaviour); performance (faster or smaller with no behaviour change); other (user-facing but none of the above).',
            },
            importance: {
              type: 'string',
              enum: [...IMPORTANCE_LEVELS],
              description:
                'Exactly one of: high (most users must act or will clearly notice); medium (affects common usage but needs no action); low (edge cases and minor polish).',
            },
            version: {
              type: ['string', 'null'],
              description:
                'The version this change shipped in if identifiable from the changelog headings, otherwise null.',
            },
            introduced: {
              type: ['string', 'null'],
              description:
                'For "fix" and "security" items only: the version where the problem being fixed first appeared, when the notes state it (e.g. "fixes bug introduced in 2.3.0" → "2.3.0"). Otherwise null.',
            },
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

/**
 * Strict JSON schema for the reduce stage. The model returns only candidate
 * ids — never rewritten item text — so merging and selection stay in code.
 */
export const CHANGES_REDUCTION_SCHEMA: ResponseSchema = {
  name: 'changelog_reduction',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      merges: {
        type: 'array',
        description:
          'Groups of candidate ids that describe the same underlying change: paraphrases of one change, or one requirement or feature that evolved across versions.',
        items: {
          type: 'object',
          properties: {
            ids: {
              type: 'array',
              items: { type: 'integer' },
              description: 'The candidate ids to merge into a single change.',
            },
            keep: {
              type: 'integer',
              description:
                'The id within "ids" whose wording and version best represent the result — the final state for something that evolved, otherwise the clearest.',
            },
          },
          required: ['ids', 'keep'],
          additionalProperties: false,
        },
      },
      drop: {
        type: 'array',
        items: { type: 'integer' },
        description:
          'Candidate ids whose change is undone within the upgrade range (added then reverted) and so is invisible to the user.',
      },
    },
    required: ['merges', 'drop'],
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

export interface ReductionMerge {
  /** Candidate ids that describe the same underlying change */
  ids: number[];
  /** The id within `ids` whose text/version represents the merged result */
  keep: number;
}

/**
 * The reduce stage's output: which candidate ids to merge and which to drop.
 * Ids absent from both lists pass through unchanged.
 */
export interface ReductionPlan {
  merges: ReductionMerge[];
  drop: number[];
}

function toIntegerList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const result: number[] = [];
  for (const entry of value) {
    const n = typeof entry === 'number' ? entry : typeof entry === 'string' ? Number(entry) : NaN;
    if (Number.isInteger(n)) result.push(n);
  }
  return result;
}

/**
 * Leniently coerces an LLM reduce response into a ReductionPlan. Malformed
 * merge groups are dropped; a `keep` outside its group falls back to the
 * group's first id. A non-conforming response degrades to "keep everything".
 */
export function coerceReductionPlan(value: unknown): ReductionPlan {
  const record = asRecord(value);
  const merges: ReductionMerge[] = [];
  if (record && Array.isArray(record.merges)) {
    for (const entry of record.merges) {
      const group = asRecord(entry);
      if (!group) continue;
      const ids = toIntegerList(group.ids);
      if (ids.length === 0) continue;
      const keepRaw = typeof group.keep === 'number' ? group.keep : Number(group.keep);
      const keep = Number.isInteger(keepRaw) && ids.includes(keepRaw) ? keepRaw : ids[0];
      merges.push({ ids, keep });
    }
  }
  return { merges, drop: toIntegerList(record?.drop) };
}

function moreSevere<T extends string>(a: T, b: T, rank: Record<T, number>): T {
  return rank[a] <= rank[b] ? a : b;
}

/**
 * Applies a reduce-stage plan to the extracted items, indexed by position
 * (id === array index). A merge group collapses to its `keep` item's wording,
 * version, and `introduced`, but escalated to the most severe category and
 * importance in the group so a merge can never hide a breaking/security change
 * behind a milder one. Dropped ids and ids merged away are removed; the rest
 * pass through. Selecting/trimming for length stays in `enforceItemBudget`.
 */
export function applyReductionPlan(items: ChangeItem[], plan: ReductionPlan): ChangeItem[] {
  const inRange = (id: number) => id >= 0 && id < items.length;
  const dropped = new Set(plan.drop.filter(inRange));
  const consumed = new Set<number>();
  const result: ChangeItem[] = [];

  for (const merge of plan.merges) {
    const ids = merge.ids.filter(id => inRange(id) && !dropped.has(id) && !consumed.has(id));
    if (ids.length === 0) continue;
    ids.forEach(id => consumed.add(id));

    const keepId = ids.includes(merge.keep) ? merge.keep : ids[0];
    const kept = items[keepId];
    let category = kept.category;
    let importance = kept.importance;
    let version = kept.version;
    let introduced = kept.introduced;
    for (const id of ids) {
      category = moreSevere(category, items[id].category, CATEGORY_RANK);
      importance = moreSevere(importance, items[id].importance, IMPORTANCE_RANK);
      version = version ?? items[id].version;
      introduced = introduced ?? items[id].introduced;
    }
    result.push({ description: kept.description, category, importance, version, introduced });
  }

  items.forEach((item, id) => {
    if (!dropped.has(id) && !consumed.has(id)) result.push(item);
  });
  return result;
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
