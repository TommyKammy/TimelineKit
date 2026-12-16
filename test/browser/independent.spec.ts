import { test, expect, type Page } from '@playwright/test';
import type { Capabilities, Scope, TimelineEntry } from '@timelinekit/core';

/**
 * Independent T2 browser contract tests.
 *
 * These tests use only the public embedding surface:
 * - `/packages/element/src/index.ts` (function API and exported constants)
 * - `/packages/element/src/define.ts` (explicit registration)
 * - `/packages/element/src/locales/ja.ts` (public Japanese dictionary)
 * - open `shadowRoot`, public `part` names, roles, text, and `<time datetime>`
 *
 * They deliberately do not import internal modules or use internal class names.
 * Provider data is synthesized in the page so the fixture stays empty.
 */

const BASE_URL = 'http://127.0.0.1:4173';
const FIXTURE_URL = `${BASE_URL}/test/browser/fixture.html`;
const ELEMENT_URL = '/packages/element/src/index.ts';
const DEFINE_URL = '/packages/element/src/define.ts';
const JA_URL = '/packages/element/src/locales/ja.ts';

const SCOPE_A: Scope = {
  tenantId: 'tenant_t2',
  subject: { type: 'incident', id: 'INC-T2-A' },
};
const SCOPE_B: Scope = {
  tenantId: 'tenant_t2',
  subject: { type: 'incident', id: 'INC-T2-B' },
};

type BrowserPageSpec = {
  entries: TimelineEntry[];
  nextCursor?: string | null;
  capabilities?: Capabilities;
  viewId?: string;
  accessVersion?: string;
};

type DictionaryMode =
  | 'none'
  | 'ja'
  | 'inherited-ja'
  | 'empty'
  | 'custom-refresh';

type RendererSpec = {
  eventType: string;
  marker?: string;
  throwOnMount?: boolean;
  throwOnDestroy?: boolean;
  inherited?: boolean;
};

type MountConfig = {
  containerId: string;
  scope: Scope;
  pagesByScope: Record<string, BrowserPageSpec>;
  sequence?: BrowserPageSpec[];
  viewerKey?: string;
  locale?: string;
  timeZone?: string;
  theme?: 'light' | 'dark' | 'auto';
  readonly?: boolean;
  dictionaryMode?: DictionaryMode;
  renderers?: RendererSpec[];
  deferred?: boolean;
  headerExtraText?: string;
  emptyStateText?: string;
};

const scopeKey = (scope: Scope): string =>
  `${scope.tenantId}/${scope.subject.type}/${scope.subject.id}`;

function makeEntry(
  id: string,
  overrides: Partial<TimelineEntry> = {},
): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope: SCOPE_A,
    projectionVersion: 1,
    family: 'activity',
    eventType: 'record.created',
    recordedAt: '2026-11-30T01:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'system', label: 'Host' },
    summary: `Summary for ${id}`,
    source: { name: 't2-independent-test' },
    contentState: 'visible',
    content: { kind: 'activity' },
    ...overrides,
  } as TimelineEntry;
}

function commentEntry(
  id: string,
  text: string,
  overrides: Partial<TimelineEntry> = {},
): TimelineEntry {
  return makeEntry(id, {
    family: 'comment',
    eventType: 'comment.created',
    summary: text,
    content: { kind: 'comment', body: { format: 'plain', text } },
    ...overrides,
  } as Partial<TimelineEntry>);
}

function restrictedEntry(
  id: string,
  state: 'redacted' | 'deleted',
  summary: string,
): TimelineEntry {
  const entry = makeEntry(id, {
    projectionVersion: state === 'redacted' ? 2 : 3,
    contentState: state,
    summary,
  } as Partial<TimelineEntry>) as any;
  delete entry.content;
  return entry as TimelineEntry;
}

/**
 * Installed in the browser page. Everything it needs is serialized in `cfg`.
 * The provider is synthesized here; no application or test code is loaded from
 * the fixture.
 */
async function mountInBrowser(cfg: any): Promise<void> {
  const mod = await import(/* @vite-ignore */ cfg.elementUrl);

  const env: any = {
    calls: [],
    deferred: [],
    events: [],
    destroyed: false,
    rendererMounts: 0,
    rendererDestroys: 0,
    openEntries: [],
  };
  (window as any).__tkEnv = (window as any).__tkEnv ?? {};
  (window as any).__tkEnv[cfg.containerId] = env;

  for (const name of [
    'timeline-ready',
    'timeline-state-change',
    'timeline-entry-open',
    'timeline-draft-state',
    'timeline-error',
  ]) {
    document.addEventListener(
      name,
      (event) => {
        const detail = (event as CustomEvent).detail;
        env.events.push({
          name,
          detail: detail === undefined ? null : JSON.parse(JSON.stringify(detail)),
          afterDestroy: env.destroyed,
        });
      },
      true,
    );
  }

  let sequenceIndex = 0;
  const provider = {
    async list(request: any): Promise<any> {
      env.calls.push({
        scope: JSON.parse(JSON.stringify(request.scope)),
        cursor: request.cursor ?? null,
        limit: request.limit,
      });
      const spec = cfg.sequence
        ? cfg.sequence[Math.min(sequenceIndex++, cfg.sequence.length - 1)]
        : cfg.pagesByScope[
            `${request.scope.tenantId}/${request.scope.subject.type}/${request.scope.subject.id}`
          ];
      if (!spec) {
        throw new Error('test provider has no page for the requested scope');
      }
      const page = {
        scope: request.scope,
        viewId: spec.viewId ?? 'view-t2',
        accessVersion: spec.accessVersion ?? 'access-t2',
        entries: spec.entries,
        nextCursor: spec.nextCursor ?? null,
        capabilities: spec.capabilities ?? {
          commentAudiences: [],
          maxCommentBytes: 0,
        },
      };
      if (cfg.deferred) {
        return await new Promise((resolve) => {
          env.deferred.push({ resolve: () => resolve(page) });
        });
      }
      return page;
    },
  };

  let dictionary: any;
  if (cfg.dictionaryMode === 'ja' || cfg.dictionaryMode === 'inherited-ja') {
    const jaMod = await import(/* @vite-ignore */ cfg.jaUrl);
    const ja = jaMod.ja ?? jaMod.default;
    dictionary =
      cfg.dictionaryMode === 'ja' ? ja : Object.create(ja as object);
  } else if (cfg.dictionaryMode === 'empty') {
    dictionary = {};
  } else if (cfg.dictionaryMode === 'custom-refresh') {
    dictionary = { 'timeline.refresh': 'CUSTOM-REFRESH-LABEL' };
  }

  const ownRenderers: Record<string, any> = {};
  const inheritedRenderers: Record<string, any> = {};
  for (const spec of cfg.renderers ?? []) {
    const renderer = {
      mount(target: HTMLElement, _entry: TimelineEntry, context: any) {
        if (spec.throwOnMount) {
          throw new Error('renderer mount failure');
        }
        env.rendererMounts += 1;
        target.textContent = spec.marker ?? '';
        if (spec.openOnMount) {
          context.onOpenEntry();
        }
        return {
          destroy() {
            env.rendererDestroys += 1;
            if (spec.throwOnDestroy) {
              throw new Error('renderer destroy failure');
            }
          },
        };
      },
    };
    if (spec.inherited) {
      inheritedRenderers[spec.eventType] = renderer;
    } else {
      ownRenderers[spec.eventType] = renderer;
    }
  }
  let renderers: any;
  if (Object.keys(inheritedRenderers).length > 0) {
    renderers = Object.create(inheritedRenderers);
    Object.assign(renderers, ownRenderers);
  } else if (Object.keys(ownRenderers).length > 0) {
    renderers = ownRenderers;
  }

  const options: any = {
    context: { scope: cfg.scope, viewerKey: cfg.viewerKey ?? 'viewer-t2' },
    provider,
    createSubmissionId: () => 'submission-t2',
    onOpenEntry: (info: any) => {
      env.openEntries.push(JSON.parse(JSON.stringify(info)));
    },
  };
  if (cfg.locale !== undefined) options.locale = cfg.locale;
  if (cfg.timeZone !== undefined) options.timeZone = cfg.timeZone;
  if (cfg.theme !== undefined) options.theme = cfg.theme;
  if (cfg.readonly !== undefined) options.readonly = cfg.readonly;
  if (dictionary !== undefined) options.dictionary = dictionary;
  if (renderers !== undefined) options.renderers = renderers;

  let container = document.getElementById(cfg.containerId);
  if (!container) {
    container = document.createElement('div');
    container.id = cfg.containerId;
    document.body.append(container);
  }
  const instance = mod.createTimeline(container, options);
  env.instance = instance;
  env.element = instance.element;
  env.container = container;

  if (cfg.headerExtraText) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = `${cfg.containerId}-header-extra`;
    button.textContent = cfg.headerExtraText;
    button.slot = 'header-extra';
    instance.element.append(button);
  }
  if (cfg.emptyStateText) {
    const marker = document.createElement('div');
    marker.id = `${cfg.containerId}-empty-state`;
    marker.textContent = cfg.emptyStateText;
    marker.slot = 'empty-state';
    instance.element.append(marker);
  }
}

async function gotoFixture(page: Page): Promise<void> {
  await page.goto(FIXTURE_URL, { waitUntil: 'load' });
}

async function mountTimeline(
  page: Page,
  config: Partial<MountConfig> & Pick<MountConfig, 'containerId' | 'scope'>,
): Promise<void> {
  const full: MountConfig = {
    viewerKey: 'viewer-t2',
    pagesByScope: {},
    ...config,
  };
  await (page.evaluate as any)(mountInBrowser, {
    ...full,
    elementUrl: ELEMENT_URL,
    jaUrl: JA_URL,
  });
}

async function waitForPhase(
  page: Page,
  containerId: string,
  phase = 'ready',
): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          (id) =>
            (window as any).__tkEnv?.[id]?.instance?.controller?.getState?.()
              ?.phase ?? null,
          containerId,
        ),
      { timeout: 10_000 },
    )
    .toBe(phase);
}

async function shadowText(page: Page, containerId: string): Promise<string> {
  return page.evaluate((id) => {
    const root = (window as any).__tkEnv?.[id]?.element?.shadowRoot;
    if (!root) {
      return '';
    }
    return root.querySelector('[part~="root"]')?.textContent ?? '';
  }, containerId);
}

async function waitForText(
  page: Page,
  containerId: string,
  text: string,
): Promise<void> {
  await expect
    .poll(() => shadowText(page, containerId), { timeout: 10_000 })
    .toContain(text);
}

async function waitForNoText(
  page: Page,
  containerId: string,
  text: string,
): Promise<void> {
  await expect
    .poll(() => shadowText(page, containerId), { timeout: 10_000 })
    .not.toContain(text);
}

async function callCount(page: Page, containerId: string): Promise<number> {
  return page.evaluate(
    (id) => (window as any).__tkEnv?.[id]?.calls?.length ?? 0,
    containerId,
  );
}

async function resolveDeferred(
  page: Page,
  containerId: string,
  index: number,
): Promise<void> {
  await page.evaluate(
    ({ id, deferredIndex }) => {
      const deferred = (window as any).__tkEnv?.[id]?.deferred?.[deferredIndex];
      if (!deferred) {
        throw new Error('no deferred provider response');
      }
      deferred.resolve();
    },
    { id: containerId, deferredIndex: index },
  );
}

async function controllerState(
  page: Page,
  containerId: string,
): Promise<any> {
  return page.evaluate(
    (id) => (window as any).__tkEnv?.[id]?.instance?.controller?.getState?.(),
    containerId,
  );
}

const japaneseCount = (text: string): number =>
  (text.match(/[\u3040-\u30ff\u3400-\u9fff]/g) ?? []).length;

const normalized = (text: string): string => text.replace(/\s+/g, ' ').trim();

test.describe('TimelineKit T2 independent browser contract', () => {
  test.beforeEach(async ({ page }) => {
    await gotoFixture(page);
  });

  test('function API renders without globally registering the custom element', async ({
    page,
  }) => {
    const api = await page.evaluate(async (url) => {
      const mod = await import(/* @vite-ignore */ url);
      return {
        tag: customElements.get('timeline-kit') ?? null,
        createTimeline: typeof mod.createTimeline,
        tagConstant: mod.TIMELINE_ELEMENT_TAG,
      };
    }, ELEMENT_URL);

    expect(api.tag).toBeNull();
    expect(api.createTimeline).toBe('function');
    expect(api.tagConstant).toBe('timeline-kit');

    await mountTimeline(page, {
      containerId: 'function-api',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [commentEntry('evt-fn-api', 'FUNCTION-API-MARKER')],
        },
      },
    });

    await waitForPhase(page, 'function-api');
    await waitForText(page, 'function-api', 'FUNCTION-API-MARKER');
    expect(
      await page.evaluate(() => customElements.get('timeline-kit') ?? null),
    ).toBeNull();
  });

  test('explicit define upgrades pre-configured elements and lists exactly once', async ({
    page,
  }) => {
    await (page.evaluate as any)(
      async (cfg: any) => {
        const env: any = { calls: 0 };
        const provider = {
          async list(request: any): Promise<any> {
            env.calls += 1;
            return {
              scope: request.scope,
              viewId: 'view-pre-upgrade',
              accessVersion: 'access-pre-upgrade',
              entries: cfg.entries,
              nextCursor: null,
              capabilities: { commentAudiences: [], maxCommentBytes: 0 },
            };
          },
        };

        const element = document.createElement('timeline-kit') as any;
        element.provider = provider;
        element.context = {
          scope: cfg.scope,
          viewerKey: 'viewer-pre-upgrade',
        };
        element.createSubmissionId = () => 'submission-pre-upgrade';
        element.locale = 'en';
        element.timeZone = 'UTC';
        element.theme = 'dark';
        document.body.append(element);

        (window as any).__preUpgrade = {
          env,
          element,
          provider,
          tagBeforeDefine: customElements.get('timeline-kit') ?? null,
        };
        await import(/* @vite-ignore */ cfg.defineUrl);
        (window as any).__preUpgrade.tagAfterDefine =
          customElements.get('timeline-kit') ?? null;
      },
      {
        entries: [commentEntry('evt-pre-upgrade', 'PRE-UPGRADE-MARKER')],
        scope: SCOPE_A,
        defineUrl: DEFINE_URL,
      },
    );

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__preUpgrade.env.calls),
      )
      .toBe(1);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as any).__preUpgrade.element.shadowRoot?.textContent ?? '',
        ),
      )
      .toContain('PRE-UPGRADE-MARKER');

    await page.waitForTimeout(200);
    const observed = await page.evaluate(() => {
      const p = (window as any).__preUpgrade;
      return {
        calls: p.env.calls,
        tagBeforeDefine: p.tagBeforeDefine,
        tagAfterDefine: p.tagAfterDefine,
        providerPreserved: p.element.provider === p.provider,
        contextId: p.element.context?.scope?.subject?.id,
        locale: p.element.locale,
        timeZone: p.element.timeZone,
        theme: p.element.theme,
      };
    });

    expect(observed.tagBeforeDefine).toBeNull();
    expect(observed.tagAfterDefine).not.toBeNull();
    expect(observed.providerPreserved).toBe(true);
    expect(observed.contextId).toBe(SCOPE_A.subject.id);
    expect(observed.locale).toBe('en');
    expect(observed.timeZone).toBe('UTC');
    expect(observed.theme).toBe('dark');
    expect(observed.calls).toBe(1);
  });

  test('untrusted text stays text and never executes or loads external resources', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    const externalRequests: string[] = [];
    page.on('request', (request) => {
      try {
        const url = new URL(request.url());
        if (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          url.origin !== BASE_URL
        ) {
          externalRequests.push(request.url());
        }
      } catch {
        // Non-HTTP requests do not matter for this test.
      }
    });

    await page.evaluate(() => {
      (window as any).__xss = undefined;
    });

    const payload =
      '<svg onload="window.__xss=4">SUMMARY-TEXT</svg>' +
      '<img src="https://evil.invalid/pixel.png" onerror="window.__xss=1">' +
      '<script>window.__xss=2</script>' +
      '<a href="javascript:window.__xss=3">dangerous link</a>';
    const summary = 'XSS-SUMMARY-TEXT';

    await mountTimeline(page, {
      containerId: 'xss',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [
            makeEntry('evt-xss', {
              family: 'comment',
              summary,
              actor: {
                kind: 'user',
                label: '<img src="https://evil.invalid/actor.png" onerror="window.__xss=5">Actor',
              },
              content: {
                kind: 'comment',
                body: { format: 'plain', text: payload },
              },
            } as Partial<TimelineEntry>),
          ],
        },
      },
    });

    await waitForPhase(page, 'xss');
    await waitForText(page, 'xss', 'SUMMARY-TEXT');

    const observed = await page.evaluate(() => {
      const root = (window as any).__tkEnv.xss.element.shadowRoot;
      const text = root.querySelector('[part~="root"]')?.textContent ?? '';
      return {
        xss: (window as any).__xss ?? null,
        html: root.innerHTML,
        img: root.querySelectorAll('img').length,
        script: root.querySelectorAll('script').length,
        iframe: root.querySelectorAll('iframe').length,
        object: root.querySelectorAll('object').length,
        embed: root.querySelectorAll('embed').length,
        handlerAttributes: [
          ...root.querySelectorAll(
            '[onerror],[onload],[onclick],[onfocus],[onmouseover]',
          ),
        ].length,
        javascriptLinks: [
          ...root.querySelectorAll('a[href]'),
        ].filter((anchor) =>
          (anchor.getAttribute('href') ?? '')
            .toLowerCase()
            .startsWith('javascript:'),
        ).length,
        text,
      };
    });

    await page.waitForTimeout(200);
    expect(observed.xss).toBeNull();
    expect(observed.img).toBe(0);
    expect(observed.script).toBe(0);
    expect(observed.iframe).toBe(0);
    expect(observed.object).toBe(0);
    expect(observed.embed).toBe(0);
    expect(observed.handlerAttributes).toBe(0);
    expect(observed.javascriptLinks).toBe(0);
    expect(observed.text).toContain('<script>');
    expect(observed.text).toContain('<img');
    expect(externalRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('unknown event types, structured bodies, and restricted rows use safe fallbacks', async ({
    page,
  }) => {
    await mountTimeline(page, {
      containerId: 'fallbacks',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [
            makeEntry('evt-unknown', {
              eventType: 'host.custom.event',
              summary: 'UNKNOWN-TYPE-SUMMARY',
              content: { kind: 'activity' },
            } as Partial<TimelineEntry>),
            makeEntry('evt-structured', {
              family: 'comment',
              eventType: 'comment.created',
              summary: 'STRUCTURED-SUMMARY',
              content: {
                kind: 'comment',
                body: {
                  format: 'structured',
                  codec: 'example.blocks',
                  formatVersion: 1,
                  data: {
                    secret: 'STRUCTURED-RAW-MUST-NOT-APPEAR',
                    blocks: [{ type: 'paragraph', text: 'raw block' }],
                  },
                  plainText: 'STRUCTURED-PLAIN-TEXT-MARKER',
                },
              },
            } as Partial<TimelineEntry>),
            restrictedEntry(
              'evt-redacted',
              'redacted',
              'REDACTED-SUMMARY-MARKER',
            ),
            restrictedEntry(
              'evt-deleted',
              'deleted',
              'DELETED-SUMMARY-MARKER',
            ),
          ],
        },
      },
    });

    await waitForPhase(page, 'fallbacks');
    await waitForText(page, 'fallbacks', 'UNKNOWN-TYPE-SUMMARY');
    const text = await shadowText(page, 'fallbacks');

    expect(text).toContain('UNKNOWN-TYPE-SUMMARY');
    expect(text).toContain('STRUCTURED-PLAIN-TEXT-MARKER');
    expect(text).not.toContain('STRUCTURED-RAW-MUST-NOT-APPEAR');
    expect(text).not.toContain('"codec"');
    expect(text).not.toContain('"blocks"');

    // Restricted rows keep a safe row shell and never resurrect content.
    const rowCount = await page.evaluate(
      (id) =>
        (window as any).__tkEnv[id].element.shadowRoot.querySelectorAll(
          '[part~="entry"]',
        ).length,
      'fallbacks',
    );
    expect(rowCount).toBe(4);
  });

  test('renderer registry uses own properties only and ignores prototype keys', async ({
    page,
  }) => {
    await mountTimeline(page, {
      containerId: 'registry',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [
            makeEntry('evt-own', {
              eventType: 'host.own',
              summary: 'OWN-SUMMARY-MARKER',
            } as Partial<TimelineEntry>),
            makeEntry('evt-inherited', {
              eventType: 'host.inherited',
              summary: 'INHERITED-SUMMARY-MARKER',
            } as Partial<TimelineEntry>),
            makeEntry('evt-constructor-key', {
              eventType: 'constructor',
              summary: 'CONSTRUCTOR-SUMMARY-MARKER',
            } as Partial<TimelineEntry>),
          ],
        },
      },
      renderers: [
        { eventType: 'host.own', marker: 'OWN-RENDERER-MARKER' },
        {
          eventType: 'host.inherited',
          marker: 'INHERITED-RENDERER-MARKER',
          inherited: true,
        },
        {
          eventType: 'constructor',
          marker: 'CONSTRUCTOR-RENDERER-MARKER',
          inherited: true,
        },
      ],
    });

    await waitForPhase(page, 'registry');
    await waitForText(page, 'registry', 'OWN-RENDERER-MARKER');
    const text = await shadowText(page, 'registry');

    expect(text).toContain('OWN-RENDERER-MARKER');
    expect(text).not.toContain('INHERITED-RENDERER-MARKER');
    expect(text).not.toContain('CONSTRUCTOR-RENDERER-MARKER');
    expect(text).toContain('INHERITED-SUMMARY-MARKER');
    expect(text).toContain('CONSTRUCTOR-SUMMARY-MARKER');
  });

  test('renderer mount failures isolate one row and renderer handles are destroyed', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));

    const firstPage = {
      entries: [
        makeEntry('evt-throw', {
          eventType: 'host.throw',
          summary: 'THROW-FALLBACK-MARKER',
        } as Partial<TimelineEntry>),
        makeEntry('evt-track', {
          eventType: 'host.track',
          summary: 'TRACK-SUMMARY-MARKER',
        } as Partial<TimelineEntry>),
        commentEntry('evt-normal', 'NORMAL-ROW-MARKER'),
      ],
    };
    const secondPage = {
      entries: [
        makeEntry('evt-throw', {
          eventType: 'host.throw',
          summary: 'THROW-FALLBACK-MARKER',
        } as Partial<TimelineEntry>),
        makeEntry('evt-track', {
          eventType: 'host.track',
          summary: 'TRACK-SUMMARY-MARKER',
          projectionVersion: 2,
        } as Partial<TimelineEntry>),
        commentEntry('evt-normal', 'NORMAL-ROW-MARKER'),
      ],
    };

    await mountTimeline(page, {
      containerId: 'renderer-errors',
      scope: SCOPE_A,
      sequence: [firstPage, secondPage],
      renderers: [
        { eventType: 'host.throw', throwOnMount: true },
        { eventType: 'host.track', marker: 'TRACK-RENDERER-MARKER' },
      ],
    });

    await waitForPhase(page, 'renderer-errors');
    await waitForText(page, 'renderer-errors', 'TRACK-RENDERER-MARKER');
    let text = await shadowText(page, 'renderer-errors');
    expect(text).toContain('THROW-FALLBACK-MARKER');
    expect(text).toContain('NORMAL-ROW-MARKER');

    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.controller.refresh(),
      'renderer-errors',
    );
    await expect
      .poll(() =>
        page.evaluate(
          (id) => (window as any).__tkEnv[id].rendererDestroys,
          'renderer-errors',
        ),
      )
      .toBeGreaterThanOrEqual(1);
    await expect
      .poll(() =>
        page.evaluate(
          (id) => (window as any).__tkEnv[id].rendererMounts,
          'renderer-errors',
        ),
      )
      .toBeGreaterThanOrEqual(2);

    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.destroy(),
      'renderer-errors',
    );
    await expect
      .poll(() =>
        page.evaluate(
          (id) => (window as any).__tkEnv[id].rendererDestroys,
          'renderer-errors',
        ),
      )
      .toBeGreaterThanOrEqual(2);
    expect(pageErrors).toEqual([]);
  });

  test('multiple instances keep scopes, data, and dictionaries isolated', async ({
    page,
  }) => {
    const entryA = commentEntry('evt-a', 'INSTANCE-A-MARKER');
    const entryB = commentEntry('evt-b', 'INSTANCE-B-MARKER', {
      scope: SCOPE_B,
    } as Partial<TimelineEntry>);

    await mountTimeline(page, {
      containerId: 'instance-one',
      scope: SCOPE_A,
      locale: 'en',
      dictionaryMode: 'ja',
      pagesByScope: {
        [scopeKey(SCOPE_A)]: { entries: [entryA] },
      },
    });
    await mountTimeline(page, {
      containerId: 'instance-two',
      scope: SCOPE_B,
      locale: 'en',
      pagesByScope: {
        [scopeKey(SCOPE_B)]: { entries: [entryB] },
      },
    });

    await waitForPhase(page, 'instance-one');
    await waitForPhase(page, 'instance-two');
    await waitForText(page, 'instance-one', 'INSTANCE-A-MARKER');
    await waitForText(page, 'instance-two', 'INSTANCE-B-MARKER');

    const one = await shadowText(page, 'instance-one');
    const two = await shadowText(page, 'instance-two');
    expect(one).not.toContain('INSTANCE-B-MARKER');
    expect(two).not.toContain('INSTANCE-A-MARKER');
    expect(japaneseCount(one)).toBeGreaterThan(0);
    expect(japaneseCount(two)).toBe(0);

    const callsBefore = await callCount(page, 'instance-two');
    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.destroy(),
      'instance-one',
    );
    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.controller.refresh(),
      'instance-two',
    );
    await waitForText(page, 'instance-two', 'INSTANCE-B-MARKER');
    expect(await callCount(page, 'instance-two')).toBeGreaterThan(callsBefore);
  });

  test('disconnect discards late work and reconnect starts a new connection generation', async ({
    page,
  }) => {
    await (page.evaluate as any)(
      async (cfg: any) => {
        await import(/* @vite-ignore */ cfg.defineUrl);
        const env: any = {
          calls: 0,
          deferred: [],
          events: [],
          pages: cfg.pages,
        };
        (window as any).__reconnect = env;
        for (const name of ['timeline-ready', 'timeline-state-change']) {
          document.addEventListener(
            name,
            () => env.events.push(name),
            true,
          );
        }
        const provider = {
          async list(request: any): Promise<any> {
            env.calls += 1;
            const page = env.pages[Math.min(env.calls - 1, env.pages.length - 1)];
            const result = {
              scope: request.scope,
              viewId: 'view-reconnect',
              accessVersion: 'access-reconnect',
              entries: page.entries,
              nextCursor: null,
              capabilities: { commentAudiences: [], maxCommentBytes: 0 },
            };
            return await new Promise((resolve) => {
              env.deferred.push({ resolve: () => resolve(result) });
            });
          },
        };
        const element = document.createElement('timeline-kit') as any;
        element.provider = provider;
        element.context = { scope: cfg.scope, viewerKey: 'viewer-reconnect' };
        element.createSubmissionId = () => 'submission-reconnect';
        element.locale = 'en';
        element.timeZone = 'UTC';
        document.body.append(element);
        env.element = element;
      },
      {
        scope: SCOPE_A,
        defineUrl: DEFINE_URL,
        pages: [
          { entries: [commentEntry('evt-old', 'OLD-CONNECTION-SECRET')] },
          { entries: [commentEntry('evt-new', 'NEW-CONNECTION-DATA')] },
        ],
      },
    );

    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__reconnect.calls),
      )
      .toBe(1);

    await page.evaluate(() => {
      const env = (window as any).__reconnect;
      env.element.remove();
    });
    await page.evaluate(() => {
      const env = (window as any).__reconnect;
      env.deferred[0].resolve();
    });
    await page.waitForTimeout(200);
    expect(
      await page.evaluate(
        () => (window as any).__reconnect.element.shadowRoot?.textContent ?? '',
      ),
    ).not.toContain('OLD-CONNECTION-SECRET');

    await page.evaluate(() => {
      const env = (window as any).__reconnect;
      document.body.append(env.element);
    });
    await expect
      .poll(() =>
        page.evaluate(() => (window as any).__reconnect.calls),
      )
      .toBe(2);
    await page.evaluate(() => {
      const env = (window as any).__reconnect;
      env.deferred[1].resolve();
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as any).__reconnect.element.shadowRoot?.textContent ?? '',
        ),
      )
      .toContain('NEW-CONNECTION-DATA');
    expect(
      await page.evaluate(
        () => (window as any).__reconnect.element.shadowRoot?.textContent ?? '',
      ),
    ).not.toContain('OLD-CONNECTION-SECRET');

    const events = await page.evaluate(
      () => (window as any).__reconnect.events,
    );
    expect(events.filter((name: string) => name === 'timeline-ready').length).toBe(
      2,
    );
  });

  test('destroy is idempotent and stops events, subscriptions, and late rendering', async ({
    page,
  }) => {
    await mountTimeline(page, {
      containerId: 'destroy',
      scope: SCOPE_A,
      deferred: true,
      sequence: [
        { entries: [commentEntry('evt-first', 'DESTROY-FIRST-PAGE')] },
        { entries: [commentEntry('evt-late', 'DESTROY-LATE-SECRET')] },
      ],
    });

    await expect
      .poll(() => callCount(page, 'destroy'))
      .toBe(1);
    await resolveDeferred(page, 'destroy', 0);
    await waitForPhase(page, 'destroy');
    await waitForText(page, 'destroy', 'DESTROY-FIRST-PAGE');

    await page.evaluate((id) => {
      void (window as any).__tkEnv[id].instance.controller.refresh();
    }, 'destroy');
    await expect
      .poll(() => callCount(page, 'destroy'))
      .toBe(2);

    const phase = await page.evaluate(
      (id) => {
        const env = (window as any).__tkEnv[id];
        env.stateAfterDestroy = 0;
        env.countStateAfterDestroy = false;
        env.instance.controller.subscribe(() => {
          if (env.countStateAfterDestroy) {
            env.stateAfterDestroy += 1;
          }
        });
        env.instance.destroy();
        env.instance.destroy();
        env.destroyed = true;
        env.countStateAfterDestroy = true;
        env.events.length = 0;
        return env.instance.controller.getState().phase;
      },
      'destroy',
    );
    expect(phase).toBe('destroyed');

    await resolveDeferred(page, 'destroy', 1);
    await page.waitForTimeout(300);

    const after = await page.evaluate(
      (id) => {
        const env = (window as any).__tkEnv[id];
        return {
          events: env.events,
          stateAfterDestroy: env.stateAfterDestroy,
          text: env.element.shadowRoot?.textContent ?? '',
        };
      },
      'destroy',
    );
    expect(after.events).toEqual([]);
    expect(after.stateAfterDestroy).toBe(0);
    expect(after.text).not.toContain('DESTROY-LATE-SECRET');
  });

  test('scope change and access invalidation remove old DOM content', async ({
    page,
  }) => {
    await mountTimeline(page, {
      containerId: 'invalidate',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [commentEntry('evt-a', 'SCOPE-A-SECRET')],
        },
        [scopeKey(SCOPE_B)]: {
          entries: [commentEntry('evt-b', 'SCOPE-B-DATA', {
            scope: SCOPE_B,
          } as Partial<TimelineEntry>)],
        },
      },
    });

    await waitForPhase(page, 'invalidate');
    await waitForText(page, 'invalidate', 'SCOPE-A-SECRET');

    await page.evaluate(
      ({ id, scope }) =>
        (window as any).__tkEnv[id].instance.controller.setContext({
          scope,
          viewerKey: 'viewer-b',
        }),
      { id: 'invalidate', scope: SCOPE_B },
    );
    await waitForText(page, 'invalidate', 'SCOPE-B-DATA');
    await waitForNoText(page, 'invalidate', 'SCOPE-A-SECRET');

    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.controller.invalidate({ reason: 'access' }),
      'invalidate',
    );
    await waitForNoText(page, 'invalidate', 'SCOPE-B-DATA');
    await waitForNoText(page, 'invalidate', 'SCOPE-A-SECRET');

    const state = await controllerState(page, 'invalidate');
    expect(state.entries).toEqual([]);
    expect(state.phase).not.toBe('ready');
  });

  test('refresh keeps focus in slotted host content', async ({ page }) => {
    await mountTimeline(page, {
      containerId: 'focus',
      scope: SCOPE_A,
      headerExtraText: 'Focus target',
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [commentEntry('evt-focus', 'FOCUS-ROW-MARKER')],
        },
      },
    });

    await waitForPhase(page, 'focus');
    await waitForText(page, 'focus', 'FOCUS-ROW-MARKER');

    const button = page.locator('#focus-header-extra');
    await button.focus();
    await expect(button).toBeFocused();

    await page.evaluate(
      (id) => (window as any).__tkEnv[id].instance.controller.refresh(),
      'focus',
    );
    await expect
      .poll(() => callCount(page, 'focus'))
      .toBe(2);

    await expect(button).toBeFocused();
    expect(
      await page.evaluate(
        () => document.activeElement?.id ?? null,
      ),
    ).toBe('focus-header-extra');
    await waitForText(page, 'focus', 'FOCUS-ROW-MARKER');
  });

  test('ja dictionary, English fallback, and own-property dictionary lookup', async ({
    page,
  }) => {
    const entry = commentEntry('evt-dictionary', 'DICTIONARY-ROW-MARKER');

    for (const [containerId, dictionaryMode] of [
      ['dict-ja', 'ja'],
      ['dict-inherited', 'inherited-ja'],
      ['dict-empty', 'empty'],
      ['dict-custom', 'custom-refresh'],
    ] as const) {
      await mountTimeline(page, {
        containerId,
        scope: SCOPE_A,
        locale: 'en',
        dictionaryMode,
        pagesByScope: {
          [scopeKey(SCOPE_A)]: { entries: [entry] },
        },
      });
      await waitForPhase(page, containerId);
      await waitForText(page, containerId, 'DICTIONARY-ROW-MARKER');
    }

    const jaText = await shadowText(page, 'dict-ja');
    const inheritedText = await shadowText(page, 'dict-inherited');
    const emptyText = await shadowText(page, 'dict-empty');
    const customText = await shadowText(page, 'dict-custom');

    expect(japaneseCount(jaText)).toBeGreaterThan(0);
    expect(jaText).not.toBe(emptyText);
    expect(japaneseCount(inheritedText)).toBe(0);
    expect(normalized(inheritedText)).toBe(normalized(emptyText));
    expect(customText).toContain('CUSTOM-REFRESH-LABEL');
    expect(japaneseCount(customText)).toBe(0);
  });

  test('timeZone controls date grouping and exact datetime stays reachable', async ({
    page,
  }) => {
    const recordedAt = '2026-11-30T23:30:00.000Z';
    const occurredAt = '2026-11-30T20:00:00.000Z';
    const entry = commentEntry('evt-timezone', 'TIMEZONE-ROW-MARKER', {
      recordedAt,
      occurredAt,
    } as Partial<TimelineEntry>);

    await mountTimeline(page, {
      containerId: 'tz-tokyo',
      scope: SCOPE_A,
      locale: 'en-US',
      timeZone: 'Asia/Tokyo',
      pagesByScope: {
        [scopeKey(SCOPE_A)]: { entries: [entry] },
      },
    });
    await mountTimeline(page, {
      containerId: 'tz-utc',
      scope: SCOPE_A,
      locale: 'en-US',
      timeZone: 'UTC',
      pagesByScope: {
        [scopeKey(SCOPE_A)]: { entries: [entry] },
      },
    });

    await waitForPhase(page, 'tz-tokyo');
    await waitForPhase(page, 'tz-utc');
    await waitForText(page, 'tz-tokyo', 'TIMEZONE-ROW-MARKER');
    await waitForText(page, 'tz-utc', 'TIMEZONE-ROW-MARKER');

    const tokyo = await shadowText(page, 'tz-tokyo');
    const utc = await shadowText(page, 'tz-utc');

    expect(tokyo).toMatch(/December\s+1,\s+2026/);
    expect(tokyo).toMatch(/8:30:00/);
    expect(utc).toMatch(/November\s+30,\s+2026/);
    expect(utc).toMatch(/(11:30:00|23:30:00)/);
    expect(tokyo).not.toBe(utc);
    // No missing dictionary key may leak into user-facing copy.
    expect(tokyo).not.toContain('timeline.');
    expect(utc).not.toContain('timeline.');

    const timeValues = await page.evaluate((id) => {
      const root = (window as any).__tkEnv[id].element.shadowRoot;
      return [...root.querySelectorAll('time')].map((time) =>
        time.getAttribute('datetime'),
      );
    }, 'tz-tokyo');
    expect(timeValues).toContain(recordedAt);
    expect(timeValues).toContain(occurredAt);
  });

  test('public parts, CSS variables, theme, slots, status, and list semantics are exposed', async ({
    page,
  }) => {
    const entries = [
      commentEntry('evt-comment', 'PART-COMMENT-MARKER'),
      makeEntry('evt-activity', {
        summary: 'PART-ACTIVITY-MARKER',
      } as Partial<TimelineEntry>),
      makeEntry('evt-change', {
        family: 'change',
        eventType: 'record.fieldsChanged',
        summary: 'PART-CHANGE-MARKER',
        content: {
          kind: 'change',
          changes: [
            {
              fieldId: 'status',
              label: 'Status',
              before: { state: 'value', value: 'open' },
              after: { state: 'value', value: 'closed' },
            },
          ],
        },
      } as Partial<TimelineEntry>),
    ];

    for (const containerId of ['public-light', 'public-dark']) {
      await mountTimeline(page, {
        containerId,
        scope: SCOPE_A,
        theme: containerId === 'public-dark' ? 'dark' : 'light',
        headerExtraText: 'HEADER-EXTRA-MARKER',
        pagesByScope: {
          [scopeKey(SCOPE_A)]: {
            entries,
            nextCursor: 'cursor-public',
          },
        },
      });
      await waitForPhase(page, containerId);
      await waitForText(page, containerId, 'PART-COMMENT-MARKER');
    }

    await mountTimeline(page, {
      containerId: 'public-empty',
      scope: SCOPE_B,
      emptyStateText: 'EMPTY-STATE-MARKER',
      pagesByScope: {
        [scopeKey(SCOPE_B)]: { entries: [] },
      },
    });
    await waitForPhase(page, 'public-empty');

    const contract = await page.evaluate(async (url) => {
      const mod = await import(/* @vite-ignore */ url);
      return {
        tag: mod.TIMELINE_ELEMENT_TAG,
        themes: [...mod.TIMELINE_THEMES],
        slots: [...mod.TIMELINE_SLOTS],
        parts: [...mod.TIMELINE_PARTS],
        cssVariables: [...mod.TIMELINE_CSS_VARIABLES],
        events: [...mod.TIMELINE_DOM_EVENTS],
      };
    }, ELEMENT_URL);

    expect(contract.tag).toBe('timeline-kit');
    expect(contract.themes).toEqual(['light', 'dark', 'auto']);
    expect(contract.slots).toEqual([
      'header-extra',
      'empty-state',
      'composer',
    ]);
    expect(contract.parts).toEqual([
      'root',
      'header',
      'status',
      'list',
      'entry',
      'comment',
      'activity',
      'composer',
      'submit-button',
      'pagination',
      'entry-actions',
      'entry-action',
      'content',
      'meta',
      'composer-text',
    ]);
    expect(contract.cssVariables).toEqual([
      '--timeline-background',
      '--timeline-text',
      '--timeline-muted',
      '--timeline-border',
      '--timeline-accent',
      '--timeline-internal-background',
      '--timeline-font-family',
      '--timeline-radius',
      '--timeline-surface',
      '--timeline-on-accent',
      '--timeline-control-border',
      '--timeline-content-font-size',
      '--timeline-meta-font-size',
      '--timeline-composer-min-height',
    ]);
    expect(contract.events).toEqual([
      'timeline-ready',
      'timeline-state-change',
      'timeline-entry-open',
      'timeline-draft-state',
      'timeline-error',
    ]);

    const structure = await page.evaluate(() => {
      const root = (window as any).__tkEnv['public-light'].element.shadowRoot;
      const part = (name: string) =>
        root.querySelector(`[part~="${name}"]`);
      const listPart = part('list') as HTMLElement | null;
      const semanticList =
        (listPart?.querySelector(
          'ol,ul,[role="list"]',
        ) as HTMLElement | null) ?? null;
      const itemSelector = 'li,[role="listitem"]';
      const items = root.querySelectorAll(itemSelector);
      return {
        root: part('root') !== null,
        header: part('header') !== null,
        status: part('status') !== null,
        list: listPart !== null,
        entry: part('entry') !== null,
        comment: part('comment') !== null,
        activity: part('activity') !== null,
        pagination: part('pagination') !== null,
        statusText: part('status')?.textContent ?? '',
        listTag: semanticList?.tagName ?? null,
        listRole: semanticList?.getAttribute('role') ?? null,
        itemCount: items.length,
      };
    });

    expect(structure.root).toBe(true);
    expect(structure.header).toBe(true);
    expect(structure.status).toBe(true);
    expect(structure.list).toBe(true);
    expect(structure.entry).toBe(true);
    expect(structure.comment).toBe(true);
    expect(structure.activity).toBe(true);
    expect(structure.pagination).toBe(true);
    expect(structure.statusText.trim().length).toBeGreaterThan(0);
    expect(structure.statusText).toContain('3');
    expect(
      structure.listTag === 'OL' ||
        structure.listTag === 'UL' ||
        structure.listRole === 'list',
    ).toBe(true);
    expect(structure.itemCount).toBeGreaterThanOrEqual(3);

    const slots = await page.evaluate(() => {
      const env = (window as any).__tkEnv;
      const header = document.getElementById('public-light-header-extra');
      const empty = document.getElementById('public-empty-empty-state');
      return {
        headerAssigned: (header as any)?.assignedSlot !== null,
        headerVisible: header
          ? header.getBoundingClientRect().height > 0
          : false,
        emptyAssigned: (empty as any)?.assignedSlot !== null,
        emptyVisible: empty
          ? empty.getBoundingClientRect().height > 0
          : false,
        statusSlot: env['public-light'].element.shadowRoot.querySelector(
          'slot[name="status"]',
        ),
      };
    });
    expect(slots.headerAssigned).toBe(true);
    expect(slots.headerVisible).toBe(true);
    expect(slots.emptyAssigned).toBe(true);
    expect(slots.emptyVisible).toBe(true);
    expect(slots.statusSlot).toBeNull();

    const theme = await page.evaluate(() => {
      const read = (id: string) => {
        const env = (window as any).__tkEnv[id];
        const host = env.element as HTMLElement;
        const root =
          host.shadowRoot?.querySelector('[part~="root"]') ?? host;
        return {
          hostBackground: getComputedStyle(host).backgroundColor,
          hostColor: getComputedStyle(host).color,
          rootBackground: getComputedStyle(root).backgroundColor,
          rootColor: getComputedStyle(root).color,
          colorScheme: getComputedStyle(host).colorScheme,
        };
      };
      return { light: read('public-light'), dark: read('public-dark') };
    });
    expect(JSON.stringify(theme.light)).not.toBe(JSON.stringify(theme.dark));

    const variable = await page.evaluate(() => {
      const env = (window as any).__tkEnv['public-light'];
      const host = env.element as HTMLElement;
      host.style.setProperty('--timeline-background', 'rgb(1, 2, 3)');
      const root = host.shadowRoot?.querySelector('[part~="root"]') ?? host;
      return {
        host: getComputedStyle(host).backgroundColor,
        root: getComputedStyle(root).backgroundColor,
        custom: getComputedStyle(host)
          .getPropertyValue('--timeline-background')
          .trim(),
      };
    });
    expect(variable.custom).toBe('rgb(1, 2, 3)');
    expect([variable.host, variable.root]).toContain('rgb(1, 2, 3)');
  });

  test('narrow viewport and standard long text do not overflow the page', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });

    const longUrl = `https://example.invalid/${'a'.repeat(220)}`;
    const longText = `LONG-TEXT-MARKER ${'長文の本文です。'.repeat(90)} ${longUrl}`;

    await mountTimeline(page, {
      containerId: 'narrow',
      scope: SCOPE_A,
      pagesByScope: {
        [scopeKey(SCOPE_A)]: {
          entries: [
            commentEntry('evt-narrow', longText, {
              summary: 'LONG-TEXT-MARKER',
            } as Partial<TimelineEntry>),
          ],
        },
      },
    });

    await waitForPhase(page, 'narrow');
    await waitForText(page, 'narrow', 'LONG-TEXT-MARKER');

    const layout = await page.evaluate(() => {
      const host = (window as any).__tkEnv.narrow.element as HTMLElement;
      return {
        innerWidth: window.innerWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        hostWidth: host.getBoundingClientRect().width,
        hostScrollWidth: host.scrollWidth,
        hostClientWidth: host.clientWidth,
      };
    });

    expect(layout.documentScrollWidth).toBeLessThanOrEqual(
      layout.innerWidth + 1,
    );
    expect(layout.bodyScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    expect(layout.hostWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
  });
});
