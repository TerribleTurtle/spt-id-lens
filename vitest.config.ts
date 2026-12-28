import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: [
      'tests/extensionHost.smoke.test.ts',
      'tests/corpus.test.ts',
      'tests/liveBenchmark.test.ts',
      'tests/ui/**',
      'node_modules/**',
      'dist/**',
    ],
    environment: 'node',
    testTimeout: 30000,
    coverage: {
      provider: 'v8',
      include: ['src/core/**/*.ts', 'src/worker/**/*.ts', 'src/mcp/**/*.ts'],
      reporter: ['text', 'json-summary'],
    },
  },
});
