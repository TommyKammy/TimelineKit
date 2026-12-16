import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The test server intentionally serves the workspace root so specs can import
// `/packages/element/src/index.ts` and fixtures directly, the same way the
// design's embedding entry is consumed.
const root = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig({
  root,
  appType: 'mpa',
  logLevel: 'warn',
  resolve: {
    alias: [
      {
        find: '@timelinekit/element/bookmark',
        replacement: `${root}/packages/element/src/bookmark.ts`,
      },
      {
        find: '@timelinekit/element/navigation',
        replacement: `${root}/packages/element/src/navigation.ts`,
      },
      {
        find: '@timelinekit/core/controller/bookmark',
        replacement: `${root}/packages/core/src/controller/bookmark.ts`,
      },
      {
        find: '@timelinekit/core/controller/history',
        replacement: `${root}/packages/core/src/controller/history.ts`,
      },
      {
        find: '@timelinekit/core/controller/activity-summary',
        replacement: `${root}/packages/core/src/controller/activity-summary.ts`,
      },
      {
        find: '@timelinekit/element/history',
        replacement: `${root}/packages/element/src/history.ts`,
      },
      {
        find: '@timelinekit/core/controller',
        replacement: `${root}/packages/core/src/controller/index.ts`,
      },
      {
        find: '@timelinekit/core/v2/search',
        replacement: `${root}/packages/core/src/v2/search/index.ts`,
      },
      {
        find: '@timelinekit/core',
        replacement: `${root}/packages/core/src/index.ts`,
      },
      {
        find: '@timelinekit/element/locales/ja',
        replacement: `${root}/packages/element/src/locales/ja.ts`,
      },
      {
        find: '@timelinekit/element/define',
        replacement: `${root}/packages/element/src/define.ts`,
      },
      {
        find: '@timelinekit/element',
        replacement: `${root}/packages/element/src/index.ts`,
      },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    fs: {
      strict: true,
    },
  },
});
