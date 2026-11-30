# TimelineKit T4 performance baseline

Generated 2026-11-30T08:01:08.692Z on the same machine as the repository checkout. This is a single-machine baseline of the **source runtime served by a local Vite dev server**, not a production bundle measurement and not a cross-engine comparison.

## Result

- Functional assertions: **351/351 passed**.
- Scenarios completed: scale, long-preview, byte-budget.
- Cold sample: 40.2 ms for the first scale mount before measured repeats.
- Errors: none.
- Long tasks (>= 50 ms): 0 across 22 measured step aggregates; observer self-test passed.

## Environment

| item | value |
| --- | --- |
| git commit | `302c2937d54678f2d9f491408be8b22de297e8ad` (working tree has local changes) |
| CPU | Apple M3 Ultra (32 logical cores) |
| memory | 524288 MiB |
| OS | darwin 27.2.0 (arm64) |
| Node | v26.13.0 |
| pnpm | 10.34.9 |
| Playwright | 1.65.1 |
| Vite | 8.4.0 |
| Chromium | 159.0.8154.6 |
| viewport | 1100x900, deviceScaleFactor 1, headless true |
| locale / time zone | en-US / UTC |
| reduced motion | reduce |

## Method

Measured code path: real `createTimeline` from `@timelinekit/element` (standard view, standard plain composer) importing the workspace source through Vite aliases. The Provider is an in-memory scripted fixture with no network, timers, storage, or host persistence, so claims about a persistent host are out of scope.

- Fixture seed: `1592594484`; synthetic entries only; no user text, bodies, or telemetry in this report.
- Warm-up: 1 discarded iteration(s) per scenario; measured repeats: 5. The first iteration in the fresh page is recorded as the cold sample and also discarded.
- A step duration is measured in-page from the action start (mount or controller call) until the controller resolves, the expected rows are in the shadow DOM, and two animation frames have elapsed. It is a settle-to-next-frame proxy, not a paint timing.
- Long tasks come from `PerformanceObserver({type:"longtask"})`; durations are task-level. The observer is flushed with two macrotasks before each step is reported. A one-time 70 ms busy-task self-test before the scenarios proves the observer sees long tasks; the report records whether that self-test passed.
- CDP `Performance.getMetrics` supplies DOM nodes (`Nodes`), JS event listeners (`JSEventListeners`), documents, layout objects, and heap sizes. The per-step `DOM elements` column is counted in-page through the light DOM and open shadow roots (elements only; CDP `Nodes` also counts text nodes). Forced GC uses `HeapProfiler.collectGarbage` + `Runtime.getHeapUsage`; forced GC is an artificial condition and not a production behavior.
- Mount durations cluster at animation-frame boundaries (about 16.7 ms in headless Chromium) because a mount resolves after the expected rows are present and frames settle; values near one frame are not a task duration.
- `page.evaluate` calls and resource closes are bounded by finite deadlines (evaluate 120000 ms, close 15000 ms, watchdog 900000 ms). A deadline rejects the run instead of blocking forever; it cannot cancel in-page JavaScript, so cleanup after a deadline is best-effort.
- 50 initial rows use a `pageSize=100` request where the provider legally returns 50 entries; the +100 step is the next request returning 100. 500 rows are reached with legal pages (50, 100, 100, 100, 100, 50).
- The 8 MiB scenario uses 40-entry pages whose per-entry and per-page JSON stay inside 64 KiB / 1 MiB; ten pages would total 400 entries and exceed 8 MiB before the 500-entry limit.
- Mount/destroy runs 10 batches x 10 cycles; DOM/listener/heap snapshots are taken before/after each batch with forced GC, and trends are reported without claiming leak proof.
- The shipped element/view/composer source registers no ResizeObserver/IntersectionObserver/MutationObserver; listener residue is therefore observed as page-level `JSEventListeners` plus per-cycle destroy checks, not as per-observer counts.
- Not included: production minified/gzip/brotli bundle, other browsers, a cold host application start, network latency, virtualization, persistent storage, screen readers, and any P95/FPS guarantee. Timings and heap values are recorded for review; only functional limits and cleanup invariants are asserted.

## 50 / 100 / 500 scale

| step | iterations | median ms | max ms | min ms | rows | DOM elements | entries | retained DTO bytes | provider requests | longtasks (n) | longtask max ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| initial-50 | 5 | 34.7 | 36.3 | 28.4 | 50 | 769 | 50 | 49384 | 1 | 0 | — |
| add-100 | 5 | 33.1 | 33.7 | 32.2 | 150 | 2143 | 150 | 148404 | 2 | 0 | — |
| hold-250 | 5 | 32.9 | 33.2 | 32 | 250 | 3516 | 250 | 244872 | 3 | 0 | — |
| hold-350 | 5 | 33 | 33.3 | 32.8 | 350 | 4890 | 350 | 342482 | 4 | 0 | — |
| hold-450 | 5 | 32.5 | 33.3 | 31.8 | 450 | 6263 | 450 | 440626 | 5 | 0 | — |
| hold-500 | 5 | 32.8 | 33.7 | 32 | 500 | 6967 | 500 | 491052 | 6 | 0 | — |
| replace-older | 5 | 34.3 | 34.7 | 31 | 100 | 1437 | 100 | 97876 | 7 | 0 | — |
| older-append | 5 | 32.4 | 35.5 | 31.3 | 200 | 2811 | 200 | 197038 | 8 | 0 | — |
| back-to-latest | 5 | 32.1 | 33.5 | 29.4 | 50 | 769 | 50 | 49384 | 9 | 0 | — |

Measured warm iteration total (mount through return-to-latest): median 296.7 ms, max 298 ms over 5 iterations.

Cold (first-ever) scale iteration: 40.2 ms, with 0 long task(s).

## Long preview (2,000 codepoints -> 4,000 codepoints)

| measurement | median ms | max ms | n |
| --- | ---: | ---: | ---: |
| mount 50 rows (one long body) | 42.8 | 43.7 | 5 |
| expand | 33.1 | 33.4 | 5 |
| collapse | 33.1 | 33.9 | 5 |
| destroy | 0.7 | 0.7 | 5 |

| observation | value |
| --- | --- |
| mounted rows / DOM elements | 50 / 770 |
| collapsed code points | 2000 |
| expanded code points | 4000 |
| expanded text equals full body | true |
| focus retained on toggle | true |
| scrolled while expanding (px) | 0 |
| toggle visual shift (px) | 0 |

## 8 MiB retained-DTO budget

| step | iterations | median ms | max ms | min ms | rows | DOM elements | entries | retained DTO bytes | provider requests | longtasks (n) | longtask max ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| initial-40 | 5 | 62.9 | 64.6 | 47.7 | 40 | 505 | 40 | 895544 | 1 | 0 | — |
| append-page-1 | 5 | 48.2 | 50.6 | 40.8 | 80 | 948 | 80 | 1791088 | 2 | 0 | — |
| append-page-2 | 5 | 43.2 | 51.4 | 41.8 | 120 | 1388 | 120 | 2686632 | 3 | 0 | — |
| append-page-3 | 5 | 47.3 | 50.9 | 41.1 | 160 | 1828 | 160 | 3582176 | 4 | 0 | — |
| append-page-4 | 5 | 43.4 | 53.9 | 41.3 | 200 | 2271 | 200 | 4477720 | 5 | 0 | — |
| append-page-5 | 5 | 49.7 | 51.9 | 41 | 240 | 2711 | 240 | 5373264 | 6 | 0 | — |
| append-page-6 | 5 | 41.6 | 52 | 41.1 | 280 | 3154 | 280 | 6268808 | 7 | 0 | — |
| append-page-7 | 5 | 44.8 | 50.2 | 43.2 | 320 | 3594 | 320 | 7164352 | 8 | 0 | — |
| append-page-8 | 5 | 44.6 | 49 | 41.5 | 360 | 4034 | 360 | 8059896 | 9 | 0 | — |
| byte-cap-replace | 5 | 45.6 | 48.5 | 42.2 | 40 | 508 | 40 | 895544 | 10 | 0 | — |
| older-continue | 5 | 44.2 | 48.6 | 40.7 | 80 | 948 | 80 | 1791088 | 11 | 0 | — |
| back-to-latest | 5 | 41.9 | 45.1 | 40 | 40 | 505 | 40 | 895544 | 12 | 0 | — |

Byte-budget fixture: 12 pages x 874.9 KiB, entries 21.9 KiB-21.9 KiB. The window is replaced when the cumulative DTO bytes would exceed 8 MiB after 400 fetched entries, before the 500-entry count limit; the retained window stays at one page and older-window loading continues.

## Mount / destroy (100 cycles)

| batch | cycles | mount median ms | mount max ms | destroy median ms | destroy max ms | nodes after GC | listeners after GC | heap after GC (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 10 | 15.4 | 17 | 0.3 | 0.4 | 24 | 18 | 12.582 |
| 2 | 10 | 16.2 | 17 | 0.3 | 0.4 | 24 | 18 | 12.585 |
| 3 | 10 | 16.5 | 16.9 | 0.3 | 0.3 | 24 | 18 | 12.585 |
| 4 | 10 | 16.3 | 16.9 | 0.3 | 0.4 | 24 | 18 | 12.587 |
| 5 | 10 | 15.85 | 17 | 0.3 | 0.4 | 24 | 18 | 12.588 |
| 6 | 10 | 15.5 | 16.7 | 0.3 | 0.3 | 24 | 18 | 12.59 |
| 7 | 10 | 16.4 | 17 | 0.3 | 0.4 | 24 | 18 | 12.591 |
| 8 | 10 | 16 | 17 | 0.3 | 0.4 | 24 | 18 | 12.595 |
| 9 | 10 | 15.5 | 17.2 | 0.3 | 0.4 | 24 | 18 | 12.595 |
| 10 | 10 | 16.15 | 17.2 | 0.25 | 0.4 | 24 | 18 | 12.595 |

Baseline after reset+GC: Nodes 24, JSEventListeners 18, heap 12.6 MiB. Last batch delta: Nodes 0, listeners 0, heap 0.01 MiB. Trends: post-GC DOM nodes and JS listeners stay within the reporting guard (slope 0 nodes/batch, 0 listeners/batch). Heap slope 0.002 MiB/batch is recorded but not treated as leak proof.

## Main-thread task time (CDP TaskDuration per iteration)

| scenario | iterations | median ms | max ms |
| --- | ---: | ---: | ---: |
| scale | 5 | 216.13 | 240.6 |
| long-preview | 5 | 28.9 | 29.79 |
| byte-budget | 5 | 553.21 | 557.58 |

## Observations (recorded, not asserted)

- **long-preview-toggle-shift**: Explicit disclosure of a 4,000-code-point body is measured as: the toggle vertical shift, whether the toggle remains in the viewport, and whether scrollY changed. Only the focus-retained and no-unexpected-scroll-jump invariants are asserted; the shift is recorded for review rather than treated as a threshold. `{"toggleShiftPx":0,"scrollYBefore":0,"scrollYAfter":0,"toggleVisibleAfter":true}`
- **mount-destroy-residue**: After 100 createTimeline/destroy cycles (10 batches), forced-GC DOM nodes and JS listeners return to the pre-batch baseline. Heap moves by a small amount and is reported, not treated as leak proof. `{"baselineNodes":24,"baselineListeners":18,"lastNodes":24,"lastListeners":18,"nodesPerBatchSlope":0,"listenersPerBatchSlope":0,"heapMiBPerBatchSlope":0.0015}`

## Assertions

All functional/limit assertions passed. These are strict contract checks (counts, window transitions, byte ceilings, cleanup); they are not performance thresholds.

## Cleanup

| resource | result |
| --- | --- |
| owned Vite server | closed |
| owned browser | closed |
| browser context | closed |
| page | closed |
| CDP session | closed with page/context |
| temporary files | none created |
| screenshots | not requested |

Cleanup guarantee: Cleanup runs from finally on normal completion and on caught exceptions. SIGKILL/SIGTERM, a host crash, or a permanent hang of the browser/engine can prevent cleanup; this run does not guarantee cleanup in those cases.

## Raw samples

Full raw samples, CDP snapshots, per-iteration measurements, assertion records, fixture byte tables, and cleanup results are in `docs/measurements/performance-baseline.json` (schema `timelinekit.performance-baseline/1`).

## Reproduction

```sh
pnpm measure:performance
# smaller smoke run:
node scripts/measure-performance.mjs --quick
```

Options: repeats=5, warmup=1, headless=true, screenshots=false, mountDestroy=10x10.

## Unobserved / limitations

- Source runtime through a Vite dev server: unbundled ESM modules, dev transforms, no minification, no gzip/brotli. Bundle size and parse cost are out of scope here.
- Single machine and single Chromium build; results are not a cross-engine, cross-OS, or low-end-device claim.
- In-memory scripted Provider: no network latency, persistence, authorization work, or host database. Persistent-host performance is not claimed.
- Step duration is an in-page settle-to-next-frame proxy (controller settled, expected rows present, two animation frames), not a First Contentful Paint / INP measurement.
- Long tasks come from the longtask observer; task boundaries can merge or split work differently across runs. No P95 or FPS guarantee is made.
- Forced GC before heap snapshots is artificial. Heap and DOM/listener series are reported with guards; they are not proof that no leak exists.
- Resource cleanup is guaranteed only on normal completion and on caught exceptions through finally. SIGKILL/SIGTERM, a host crash, or a permanent hang of the browser/engine can leave the owned browser or Vite processes behind; page.evaluate/close calls use finite deadlines (see options.deadlines) but rejecting a deadline is best-effort and does not cancel in-page JavaScript.
- Mount/destroy measures createTimeline + initial render + destroy; it does not exercise navigation, host routing, or bfcache.
- Screenshots (when requested) are viewport captures of the synthetic fixture, not visual-regression baselines.
- No UI event bodies, internal notes, or host content are sent anywhere: the report carries synthetic ids, sizes, counts, and durations only.

### Modern Web Guidance

- **`performance`**: The harness measures long tasks with `PerformanceObserver` instead of inferring responsiveness from timers, and records that content-visibility/virtualization is deliberately absent (500 rows stay in the DOM) because the design defers virtualization until measurement justifies it ("DON'T apply `content-visibility: auto` on smaller, simpler pages"). Forced GC is reported as an artificial condition so heap variance is not confused with a leak.
