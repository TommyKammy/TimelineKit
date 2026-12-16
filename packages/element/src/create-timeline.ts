/**
 * Functional embedding API.
 *
 * `createTimeline(container, options)` mounts the standard view into a native
 * `div` with an open shadow root. It never registers or upgrades a custom
 * element, so hosts can use it without `customElements` support and without
 * global registration side effects.
 *
 * The view is appended before the first fetch starts, and `createTimeline`
 * performs exactly one initial `refresh()` (matching the design's "connect,
 * then one initial fetch" rule). `destroy()` is idempotent and removes the
 * mount node.
 */

import type { TimelineController } from '@timelinekit/core/controller';
import type {
  CreateTimelineOptions,
  TimelineInstance,
} from './contract.js';
import { TimelineRuntime } from './runtime.js';

function isElement(value: unknown): value is HTMLElement {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Node).nodeType === Node.ELEMENT_NODE
  );
}

function requireOptions(
  options: CreateTimelineOptions,
): asserts options is CreateTimelineOptions {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createTimeline() requires an options object.');
  }
  if (
    options.provider === null ||
    typeof options.provider !== 'object' ||
    typeof options.provider.list !== 'function'
  ) {
    throw new TypeError('createTimeline() requires options.provider.list().');
  }
  if (
    options.context === null ||
    typeof options.context !== 'object' ||
    typeof options.context.viewerKey !== 'string'
  ) {
    throw new TypeError('createTimeline() requires options.context.');
  }
  if (typeof options.createSubmissionId !== 'function') {
    throw new TypeError(
      'createTimeline() requires a synchronous options.createSubmissionId().',
    );
  }
}

export function createTimeline(
  container: HTMLElement,
  options: CreateTimelineOptions,
): TimelineInstance {
  if (!isElement(container)) {
    throw new TypeError('createTimeline() requires an HTMLElement container.');
  }
  requireOptions(options);

  const mount = document.createElement('div');
  mount.setAttribute('data-timelinekit-mount', '');
  if (options.theme !== undefined) {
    mount.setAttribute('theme', options.theme);
  }
  const shadow = mount.attachShadow({ mode: 'open' });
  const runtime = new TimelineRuntime(mount, shadow, { ...options });
  container.append(mount);
  let destroyStarted = false;
  const lifetime = new AbortController();
  const destroy = (): void => {
    if (destroyStarted) {
      return;
    }
    destroyStarted = true;
    lifetime.abort();
    runtime.destroy();
    mount.remove();
  };

  let started = false;
  try {
    started = runtime.start();
  } catch (error) {
    destroy();
    throw error;
  }
  if (!started) {
    const error = runtime.getStartError();
    destroy();
    if (error instanceof Error) {
      throw error;
    }
    throw new TypeError(
      'createTimeline() could not start; check provider, context, and createSubmissionId.',
    );
  }

  const controller: TimelineController | null = runtime.getController();
  if (!controller) {
    destroy();
    throw new TypeError('createTimeline() could not create a controller.');
  }

  return {
    controller,
    signal: lifetime.signal,
    element: mount,
    getDraftState: () => runtime.getDraftState(),
    revealEntry: runtime.navigation.revealEntry,
    showNewer: runtime.navigation.showNewer,
    restorePosition: runtime.navigation.restorePosition,
    resetNavigation: runtime.navigation.reset,
    findVisibleEntry: (entryId) => runtime.findVisibleEntry(entryId),
    destroy,
  };
}
