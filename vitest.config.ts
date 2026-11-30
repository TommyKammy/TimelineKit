import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@timelinekit/core/controller',
        replacement: fromRoot('./packages/core/src/controller/index.ts'),
      },
      {
        find: '@timelinekit/core',
        replacement: fromRoot('./packages/core/src/index.ts'),
      },
      {
        find: '@timelinekit/element',
        replacement: fromRoot('./packages/element/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: [
      'packages/**/test/**/*.test.ts',
      'test/**/*.test.ts',
    ],
  },
});
