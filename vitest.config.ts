import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // 'forks' loads vitest twice when the cwd drive letter is lowercase ("c:\..."), which
    // fails every suite with "failed to find the current suite". Threads avoid it.
    pool: 'threads',
    testTimeout: 10000,
  },
});
