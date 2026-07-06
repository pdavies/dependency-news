import { describe, it, expect } from 'vitest';
import {
  coerceChangeItems,
  coerceReductionPlan,
  applyReductionPlan,
  dropIntraRangeFixes,
  sortChangeItems,
  enforceItemBudget,
  renderChangeItemsText,
} from './structured-summary.js';
import type { ChangeItem } from './types.js';

function item(overrides: Partial<ChangeItem>): ChangeItem {
  return {
    description: 'Something changed',
    category: 'feature',
    importance: 'medium',
    version: null,
    introduced: null,
    ...overrides,
  };
}

describe('coerceChangeItems', () => {
  it('accepts a {changes: [...]} wrapper', () => {
    const items = coerceChangeItems({
      changes: [
        { description: 'Removed Node 16 support', category: 'breaking', importance: 'high', version: '5.0.0' },
      ],
    });
    expect(items).toEqual([
      { description: 'Removed Node 16 support', category: 'breaking', importance: 'high', version: '5.0.0', introduced: null },
    ]);
  });

  it('coerces the introduced field, defaulting to null and stripping a leading v', () => {
    const items = coerceChangeItems({
      changes: [
        { description: 'Fixed a vuln', category: 'security', importance: 'high', version: '5.6.2', introduced: 'v5.6.1' },
        { description: 'A fix', category: 'fix', importance: 'low', version: null },
      ],
    });
    expect(items[0].introduced).toBe('5.6.1');
    expect(items[1].introduced).toBeNull();
  });

  it('accepts a bare array', () => {
    const items = coerceChangeItems([
      { description: 'Added --json flag', category: 'feature', importance: 'medium', version: null },
    ]);
    expect(items).toHaveLength(1);
  });

  it('accepts an {items: [...]} wrapper', () => {
    const items = coerceChangeItems({
      items: [{ description: 'A change', category: 'fix', importance: 'low', version: null }],
    });
    expect(items).toHaveLength(1);
  });

  it('drops entries without a description', () => {
    const items = coerceChangeItems({
      changes: [
        { description: '', category: 'fix', importance: 'low', version: null },
        { category: 'fix', importance: 'low', version: null },
        'not an object',
        { description: 'Valid', category: 'fix', importance: 'low', version: null },
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('Valid');
  });

  it('coerces unknown categories to other and unknown importances to medium', () => {
    const items = coerceChangeItems({
      changes: [{ description: 'A change', category: 'enhancement', importance: 'critical', version: null }],
    });
    expect(items[0].category).toBe('other');
    expect(items[0].importance).toBe('medium');
  });

  it('normalizes category/importance case and strips a leading v from versions', () => {
    const items = coerceChangeItems({
      changes: [{ description: 'A change', category: 'Breaking', importance: 'HIGH', version: 'v2.0.0' }],
    });
    expect(items[0]).toEqual({ description: 'A change', category: 'breaking', importance: 'high', version: '2.0.0', introduced: null });
  });

  it('returns [] for non-list shapes', () => {
    expect(coerceChangeItems(null)).toEqual([]);
    expect(coerceChangeItems('text')).toEqual([]);
    expect(coerceChangeItems({ summary: 'nope' })).toEqual([]);
  });
});

describe('dropIntraRangeFixes', () => {
  it('drops a security fix for a vulnerability introduced within the range (the chalk case)', () => {
    const items = [
      item({ description: 'Fix a vulnerability in chalk 5.6.1', category: 'security', importance: 'high', version: '5.6.2', introduced: '5.6.1' }),
      item({ description: 'Added ansi256 helper', category: 'feature', version: '5.4.0' }),
    ];
    const result = dropIntraRangeFixes(items, '5.3.0', '5.6.2');
    expect(result.map(i => i.description)).toEqual(['Added ansi256 helper']);
  });

  it('keeps fixes for problems that predate the current version', () => {
    const items = [
      item({ description: 'Fix CVE present since 4.x', category: 'security', introduced: '4.0.0' }),
    ];
    expect(dropIntraRangeFixes(items, '5.3.0', '5.6.2')).toHaveLength(1);
  });

  it('keeps the fix when the user is on the affected version', () => {
    const items = [
      item({ description: 'Fix a vulnerability in 5.6.1', category: 'security', introduced: '5.6.1' }),
    ];
    // current IS the vulnerable version: the fix matters
    expect(dropIntraRangeFixes(items, '5.6.1', '5.6.2')).toHaveLength(1);
  });

  it('keeps items with no or unparseable introduced version', () => {
    const items = [
      item({ description: 'Fix something', category: 'fix', introduced: null }),
      item({ description: 'Fix another thing', category: 'fix', introduced: 'unknown' }),
    ];
    expect(dropIntraRangeFixes(items, '5.3.0', '5.6.2')).toHaveLength(2);
  });

  it('never drops non-fix categories even with an in-range introduced version', () => {
    const items = [
      item({ description: 'New flag', category: 'feature', introduced: '5.5.0' }),
      item({ description: 'Removed API', category: 'breaking', introduced: '5.5.0' }),
    ];
    expect(dropIntraRangeFixes(items, '5.3.0', '5.6.2')).toHaveLength(2);
  });

  it('keeps everything when the range endpoints cannot be parsed', () => {
    const items = [item({ description: 'Fix', category: 'fix', introduced: '5.5.0' })];
    expect(dropIntraRangeFixes(items, 'garbage', '5.6.2')).toHaveLength(1);
  });

  it('handles version ranges for the current version', () => {
    const items = [item({ description: 'Fix', category: 'fix', introduced: '5.5.0' })];
    expect(dropIntraRangeFixes(items, '^5.3.0', '5.6.2')).toHaveLength(0);
  });
});

describe('coerceReductionPlan', () => {
  it('reads merges and drop lists', () => {
    const plan = coerceReductionPlan({ merges: [{ ids: [0, 2], keep: 2 }], drop: [1] });
    expect(plan).toEqual({ merges: [{ ids: [0, 2], keep: 2 }], drop: [1] });
  });

  it('falls back to the first id when keep is outside the group', () => {
    const plan = coerceReductionPlan({ merges: [{ ids: [3, 4], keep: 9 }], drop: [] });
    expect(plan.merges[0].keep).toBe(3);
  });

  it('drops malformed groups and coerces numeric strings', () => {
    const plan = coerceReductionPlan({
      merges: [{ ids: [], keep: 0 }, { ids: ['1', '2'], keep: '2' }, 'nope'],
      drop: ['3', 4.5, 'x'],
    });
    expect(plan.merges).toEqual([{ ids: [1, 2], keep: 2 }]);
    expect(plan.drop).toEqual([3]);
  });

  it('degrades to keep-everything for a non-conforming response', () => {
    expect(coerceReductionPlan(null)).toEqual({ merges: [], drop: [] });
    expect(coerceReductionPlan('text')).toEqual({ merges: [], drop: [] });
  });
});

describe('applyReductionPlan', () => {
  const items = [
    item({ description: 'Now ships as ESM only', category: 'breaking', importance: 'high', version: '3.0.0' }),
    item({ description: 'Migrated from CommonJS to ESM', category: 'feature', importance: 'medium', version: '2.9.0' }),
    item({ description: 'Added a --json flag', category: 'feature', version: '3.0.0' }),
    item({ description: 'Experimental cache, later removed', category: 'feature', version: '2.8.0' }),
  ];

  it('merges a group to the kept item, escalating category/importance', () => {
    const result = applyReductionPlan(items, { merges: [{ ids: [0, 1], keep: 1 }], drop: [] });
    // keep=1's wording survives, but the breaking category from id 0 wins
    const merged = result.find(i => i.description === 'Migrated from CommonJS to ESM');
    expect(merged?.category).toBe('breaking');
    expect(merged?.importance).toBe('high');
    expect(result).toHaveLength(3); // 0+1 merged, 2 and 3 pass through
  });

  it('removes dropped ids and passes through unmentioned ids', () => {
    const result = applyReductionPlan(items, { merges: [], drop: [3] });
    expect(result.map(i => i.description)).toEqual([
      'Now ships as ESM only',
      'Migrated from CommonJS to ESM',
      'Added a --json flag',
    ]);
  });

  it('ignores out-of-range ids and never double-counts a merged id', () => {
    const result = applyReductionPlan(items, { merges: [{ ids: [0, 1, 99], keep: 0 }, { ids: [1, 2], keep: 2 }], drop: [] });
    // id 1 is consumed by the first group, so the second group keeps only id 2
    expect(result.map(i => i.description)).toEqual([
      'Now ships as ESM only',
      'Added a --json flag',
      'Experimental cache, later removed',
    ]);
  });
});

describe('sortChangeItems', () => {
  it('orders by category severity then importance', () => {
    const sorted = sortChangeItems([
      item({ description: 'perf', category: 'performance', importance: 'high' }),
      item({ description: 'minor feature', category: 'feature', importance: 'low' }),
      item({ description: 'security fix', category: 'security', importance: 'high' }),
      item({ description: 'big feature', category: 'feature', importance: 'high' }),
      item({ description: 'breaking', category: 'breaking', importance: 'high' }),
    ]);
    expect(sorted.map(i => i.description)).toEqual([
      'breaking',
      'security fix',
      'big feature',
      'minor feature',
      'perf',
    ]);
  });
});

describe('enforceItemBudget', () => {
  it('caps items at the target', () => {
    const items = Array.from({ length: 6 }, (_, i) => item({ description: `Change ${i}` }));
    expect(enforceItemBudget(items, 3)).toHaveLength(3);
  });

  it('always keeps breaking and security items, even over budget', () => {
    const items = [
      item({ description: 'b1', category: 'breaking' }),
      item({ description: 'b2', category: 'breaking' }),
      item({ description: 's1', category: 'security' }),
      item({ description: 'f1', category: 'feature' }),
      item({ description: 'f2', category: 'feature' }),
    ];
    const result = enforceItemBudget(items, 2);
    expect(result.map(i => i.description)).toEqual(['b1', 'b2', 's1']);
  });

  it('keeps the most important non-breaking items within budget', () => {
    const items = [
      item({ description: 'low fix', category: 'fix', importance: 'low' }),
      item({ description: 'high feature', category: 'feature', importance: 'high' }),
      item({ description: 'medium fix', category: 'fix', importance: 'medium' }),
    ];
    const result = enforceItemBudget(items, 2);
    expect(result.map(i => i.description)).toEqual(['high feature', 'medium fix']);
  });
});

describe('renderChangeItemsText', () => {
  it('renders tags for breaking/security/deprecation and versions when present', () => {
    const text = renderChangeItemsText([
      item({ description: 'Removed legacy API', category: 'breaking', importance: 'high', version: '5.0.0' }),
      item({ description: 'Added --json flag', category: 'feature', version: null }),
    ]);
    expect(text).toBe('• [BREAKING] Removed legacy API (v5.0.0)\n• Added --json flag');
  });
});
