import assert from 'node:assert/strict';
import { basename, join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { optionalBrowserCss } from '../../../scripts/optional-browser-css.mjs';
import { optimizeOptionalBrowser } from '../../../scripts/optimize-optional-browser.mjs';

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
  const modules = new Set();
  const editor = new Set();
  for (const path of all) {
    for (const [file, info] of Object.entries(outputs[path].inputs)) {
      if (!info.bytesInOutput) continue;
      const id = file.replaceAll('\\', '/').split('node_modules/').at(-1);
      if (!/^@(timelinekit|nobita)\//.test(id)) continue;
      assert(!modules.has(id), 'duplicate module ' + id);
      modules.add(id);
      if (id.startsWith('@nobita/') || id.endsWith('/dist/m3.js')) editor.add(path);
    }
  }
  return { initial, onReply, all, editor };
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
  const metrics = {};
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
    const { initial, onReply, all, editor } = traceOutputs(outputs, root);
    if (name === 'eager' || name === 'eagerCombined') assert(editor.has(root), 'missing synchronous editor');
    else for (const path of initial) assert(!editor.has(path), 'editor in ' + name);
    let initialBytes = 0, replyBytes = 0, total = 0;
    for (const path of all) {
      const file = result.outputFiles.find(item => item.path === resolve(path));
      const code = await optimizeOptionalBrowser(file.text);
      const gzip = gzipSync(code);
      total += gzip.length;
      if (initial.has(path)) initialBytes += gzip.length;
      else if (onReply.has(path)) replyBytes += gzip.length;
      if (name === 'split') files.set('/' + basename(path), {
        gzip, initial: initial.has(path), onReply: onReply.has(path),
      });
    }
    metrics[name] = { initial: initialBytes, reply: replyBytes, other: total - initialBytes - replyBytes, total };
    if (name === 'split') {
      assert(editor.size > 0 && files.size === all.size, 'missing deferred output');
    }
  }
  for (const [name, kib] of Object.entries({ search: 40, conversation: 56, split: 60 })) {
    assert(metrics[name].initial <= kib * 1024, name + ' initial gzip ' + metrics[name].initial);
  }
  return { metrics, files };
}

// Keep the v0.2.1 consumer intact. Also measure all new exports together with the original ones.
export async function buildFullWithViewer(build, temp, packedCore, links) {
  const original = await readFile(join(temp, 'installed-full.js'), 'utf8');
  const entry = join(temp, 'installed-viewer.js');
  const host = links ? `import * as links from ${JSON.stringify(links)};globalThis.links=links;` : '';
  await writeFile(entry, original + `import * as viewer from '${adapter}/viewer';globalThis.viewer=viewer;` + host);
  const result = await build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser',
    minify: true, metafile: true, write: false, plugins: [packedCore, optionalBrowserCss],
  });
  traceOutputs(result.metafile.outputs, Object.keys(result.metafile.outputs)[0]);
  return optimizeOptionalBrowser(result.outputFiles[0].text);
}
