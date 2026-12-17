import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { basename, join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { optionalBrowserCss } from '../../../scripts/optional-browser-css.mjs';
import { optimizeOptionalBrowser, precompressBrowserAsset } from '../../../scripts/optimize-optional-browser.mjs';

const adapter = '@timelinekit/nobita-adapter';
const plain = "import {createTimeline} from '@timelinekit/element'; globalThis.timeline=createTimeline;";
const search = `import * as search from '${adapter}/search';globalThis.search=search;`;
const viewer = `import {mountConversationView} from '${adapter}/viewer';globalThis.mountConversationView=mountConversationView;`;

// Trace the static closure separately from the transitive dynamic import graph.
// esbuild records paths relative to its working directory, including chunk imports.
export function traceOutputs(outputs, entry) {
  const initial = new Set();
  const all = new Set();
  function visit(path, seen, dynamic) {
    if (seen.has(path)) return;
    const output = outputs[path];
    assert(output, 'unaccounted import ' + path);
    seen.add(path);
    for (const edge of output.imports) {
      assert(!edge.external, 'external dependency ' + edge.path);
      if (dynamic || edge.kind !== 'dynamic-import') visit(edge.path, seen, dynamic);
    }
  }
  visit(entry, initial, false);
  visit(entry, all, true);
  assert.equal(all.size, Object.keys(outputs).length, 'orphan output');
  const onReply = new Set(initial);
  for (const path of initial) {
    for (const edge of outputs[path].imports) {
      if (edge.kind === 'dynamic-import') visit(edge.path, onReply, false);
    }
  }
  const modules = new Map();
  const editor = new Set();
  for (const path of all) {
    for (const [file, info] of Object.entries(outputs[path].inputs)) {
      if (!info.bytesInOutput) continue;
      const id = file.replaceAll('\\', '/').split('node_modules/').at(-1);
      if (!/^@(timelinekit|nobita)\//.test(id)) continue;
      assert(!modules.has(id), 'duplicate module ' + id);
      modules.set(id, path);
      if (id.startsWith('@nobita/') || /^@timelinekit\/nobita-adapter\/dist\/(?:m3|editor-input|editor-keyboard|rich-doc)\.js$/.test(id)) editor.add(path);
    }
  }
  return { initial, onReply, all, editor, modules };
}

// Check the actual packed dependency graph, including renderers that remain
// reachable but must not be fetched by a normal reply or edit.
export function assertLiteEditor({ modules, onReply, initial }, split) {
  const path = name => modules.get('@nobita/element/dist/' + name + '.js');
  assert(onReply.has(path('lite')), 'missing lite editor');
  assert(!path('index') && !path('element'), 'unexpected standard Nobita entry');
  if (split) assert(!initial.has(path('lite')), 'eager lite editor');
  for (const name of ['table-view', 'database-view', 'database-popovers']) {
    assert(path(name), 'missing ' + name);
    if (split) assert(!onReply.has(path(name)), name + ' loaded on reply');
  }
}

export async function buildViewerBundles(build, temp) {
  const sources = {
    search: plain + search,
    sync: plain + `import * as adapter from '${adapter}/sync';globalThis.adapter=adapter;`,
    eager: plain + `import * as adapter from '${adapter}/conversation';globalThis.adapter=adapter;`,
    eagerCombined: plain + viewer.replace('/viewer', '/conversation') + search + `
      import {mountEditView} from '${adapter}/edits';globalThis.mountEditView=mountEditView;`,
    conversation: plain + viewer,
    split: plain + viewer + search + `
      import {mountEditView} from '${adapter}/viewer';
      globalThis.mountEditView=mountEditView;
      globalThis.loadEditor=()=>import('${adapter}/attachments');`,
  };
  const metrics = {}, brotli = {}, gzipBest = {};
  const files = new Map();
  for (const [name, source] of Object.entries(sources)) {
    const entry = join(temp, name + '.js');
    await writeFile(entry, source);
    const result = await build({
      entryPoints: [entry], bundle: true, platform: 'browser', format: 'esm',
      minify: true, metafile: true, splitting: name === 'split',
      outdir: join(temp, 'out'), write: false, plugins: [optionalBrowserCss],
    });
    const outputs = result.metafile.outputs;
    const root = Object.keys(outputs).find(path => basename(path) === name + '.js');
    const graph = traceOutputs(outputs, root);
    for (const id of graph.modules.keys()) assert(!id.endsWith('/history.js'), id);
    checkOptionalModules(graph.modules, 'off');
    const { initial, onReply, all, editor } = graph;
    if (['eager', 'eagerCombined', 'split'].includes(name)) assertLiteEditor(graph, name === 'split');
    if (name === 'eager' || name === 'eagerCombined') assert(editor.has(root), 'missing synchronous editor');
    else for (const path of initial) assert(!editor.has(path), 'editor in ' + name);
    const empty = () => ({ initial: 0, reply: 0, other: 0, total: 0 });
    metrics[name] = empty();
    brotli[name] = empty();
    gzipBest[name] = empty();
    for (const path of all) {
      const file = result.outputFiles.find(item => item.path === resolve(path));
      // Only the closed graph's entry can opt in. No static or dynamic edge
      // may import it before its lexical constants are initialized.
      const entryWithoutImporters = path === root &&
        !Object.values(outputs).some(output => output.imports.some(edge => edge.path === path));
      const code = await optimizeOptionalBrowser(file.text, { entryWithoutImporters });
      const encoded = precompressBrowserAsset(code);
      const phase = initial.has(path) ? 'initial' : onReply.has(path) ? 'reply' : 'other';
      // The historical budget always uses the default gzip level, including in CI.
      for (const [measures, bytes] of [
        [metrics[name], gzipSync(code)],
        [gzipBest[name], encoded.gzip],
        [brotli[name], encoded.br],
      ]) {
        measures[phase] += bytes.length;
        measures.total += bytes.length;
      }
      if (name === 'split') files.set('/' + basename(path), {
        ...encoded, initial: initial.has(path), onReply: onReply.has(path),
      });
    }
    if (name === 'split') {
      assert(editor.size > 0 && files.size === all.size, 'missing deferred output');
    }
  }
  for (const [name, kib] of Object.entries({ search: 40, conversation: 56, split: 60 })) {
    assert(metrics[name].initial <= kib * 1024, name + ' initial gzip ' + metrics[name].initial);
  }
  assert(metrics.split.reply <= 90 * 1024, 'reply gzip ' + metrics.split.reply);
  return { metrics, brotli, gzipBest, files };
}

function checkOptionalModules(modules, mode) {
  assert.equal(modules.has('@timelinekit/element/dist/navigation.js'), mode !== 'off');
  assert.equal(modules.has('@timelinekit/element/dist/bookmark.js'), mode === 'bookmark');
  assert.equal(modules.has('@timelinekit/core/dist/controller/bookmark.js'), mode === 'bookmark');
}

// Keep the v0.2.1 consumer intact. Also measure all new exports together with the original ones.
export async function buildFullWithViewer(build, temp, packedCore, links, history = false, mode = 'off') {
  const original = await readFile(join(temp, 'installed-full.js'), 'utf8');
  const entry = join(temp, 'installed-viewer.js');
  const host = links ? `import * as links from ${JSON.stringify(links)};globalThis.links=links;` : '';
  const extra = history ? "import * as api from '@timelinekit/core/controller/history';import * as ui from '@timelinekit/element/history';globalThis.historyKit={api,ui};" : '';
  const navigation = mode === 'off' ? '' :
    "import * as nav from '@timelinekit/element/navigation';globalThis.timelineNavigation=nav;";
  const bookmark = mode === 'bookmark' ?
    "import * as store from '@timelinekit/core/controller/bookmark';import * as mark from '@timelinekit/element/bookmark';globalThis.bookmarkKit={store,mark};" +
    `import * as client from ${JSON.stringify(resolve(links, '../bookmark-http-client.ts'))};globalThis.bookmarkClient=client;` : '';
  await writeFile(entry, original + `import * as viewer from '${adapter}/viewer';globalThis.viewer=viewer;` + host + extra + navigation + bookmark);
  const result = await build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser',
    minify: true, metafile: true, write: false, plugins: [packedCore, optionalBrowserCss],
  });
  const graph = traceOutputs(result.metafile.outputs, Object.keys(result.metafile.outputs)[0]);
  assertLiteEditor(graph, false);
  checkOptionalModules(graph.modules, mode);
  return optimizeOptionalBrowser(result.outputFiles[0].text);
}
