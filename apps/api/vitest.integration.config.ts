import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.integration.test.ts'],
    testTimeout: 15000,
    hookTimeout: 30000,
    fileParallelism: false,
    setupFiles: ['src/auth/authority-test-setup.ts'],
  },
});
