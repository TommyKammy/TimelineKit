import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@timelinekit/element/bookmark',
        replacement: fromRoot('./packages/element/src/bookmark.ts'),
      },
      {
        find: '@timelinekit/element/navigation',
        replacement: fromRoot('./packages/element/src/navigation.ts'),
      },
      {
        find: '@timelinekit/core/controller/bookmark',
        replacement: fromRoot('./packages/core/src/controller/bookmark.ts'),
      },
      {
        find: '@timelinekit/element/history',
        replacement: fromRoot('./packages/element/src/history.ts'),
      },
      {
        find: '@timelinekit/core/controller/history',
        replacement: fromRoot('./packages/core/src/controller/history.ts'),
      },
      {
        find: '@timelinekit/core/controller/activity-summary',
        replacement: fromRoot('./packages/core/src/controller/activity-summary.ts'),
      },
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
