import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only run tests from source; without this, vitest also picks up the
    // compiled copies in dist/, running every test twice (and against stale
    // code whenever dist hasn't been rebuilt).
    include: ['src/**/*.test.ts'],
  },
});
