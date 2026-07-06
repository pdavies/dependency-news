import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createFileDebugLogger } from './debug-logger.js';

describe('createFileDebugLogger', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dep-news-debug-'));
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('records entries from any channel with label, message, and detail', () => {
    const file = join(dir, 'debug.log');
    const logger = createFileDebugLogger(file);

    logger.log({ channel: 'github', label: 'facebook/react', message: 'GET releases page 2 → 200' });
    logger.log({ channel: 'changelog', message: 'stopped pagination at v18.0.0' });
    logger.scope('llm').log('left-pad extract', '→ request', '--- prompt ---\nbody\n--- end prompt ---');

    const contents = readFileSync(file, 'utf-8');
    // Channel + label render together; channel alone when no label
    expect(contents).toContain('github/facebook/react  GET releases page 2 → 200');
    expect(contents).toContain('changelog  stopped pagination at v18.0.0');
    // scope(...) binds the channel and forwards the rest
    expect(contents).toContain('llm/left-pad extract  → request');
    expect(contents).toContain('--- prompt ---\nbody\n--- end prompt ---');
  });

  it('appends each run, keeping the history of previous runs', () => {
    const file = join(dir, 'debug.log');
    createFileDebugLogger(file).log({ channel: 'a', message: 'first run' });
    createFileDebugLogger(file).log({ channel: 'b', message: 'second run' });
    const contents = readFileSync(file, 'utf-8');
    expect(contents).toContain('first run');
    expect(contents).toContain('second run');
    // Each run writes its own header, so runs are distinguishable
    expect(contents.match(/# dependency-news debug log — run at/g)).toHaveLength(2);
  });
});
