import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/corpus.test.ts', 'tests/liveBenchmark.test.ts'],
    environment: 'node',
    testTimeout: 120000,
  },
});
