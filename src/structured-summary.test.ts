import { describe, it, expect } from 'vitest';
import {
  coerceChangeItems,
  dedupeChangeItems,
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
      { description: 'Removed Node 16 support', category: 'breaking', importance: 'high', version: '5.0.0' },
    ]);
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
    expect(items[0]).toEqual({ description: 'A change', category: 'breaking', importance: 'high', version: '2.0.0' });
  });

  it('returns [] for non-list shapes', () => {
    expect(coerceChangeItems(null)).toEqual([]);
    expect(coerceChangeItems('text')).toEqual([]);
    expect(coerceChangeItems({ summary: 'nope' })).toEqual([]);
  });
});

describe('dedupeChangeItems', () => {
  it('merges items with effectively identical descriptions', () => {
    const items = dedupeChangeItems([
      item({ description: 'Removed Node 16 support.', category: 'other', importance: 'low', version: '5.2.0' }),
      item({ description: 'removed node 16 support', category: 'breaking', importance: 'high', version: '5.0.0' }),
    ]);
    expect(items).toHaveLength(1);
    // Keeps the most severe category/importance and the earliest version
    expect(items[0].category).toBe('breaking');
    expect(items[0].importance).toBe('high');
    expect(items[0].version).toBe('5.0.0');
  });

  it('keeps distinct items', () => {
    const items = dedupeChangeItems([
      item({ description: 'Added X' }),
      item({ description: 'Added Y' }),
    ]);
    expect(items).toHaveLength(2);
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
