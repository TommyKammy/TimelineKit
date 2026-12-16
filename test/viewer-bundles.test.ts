import { expect, it } from 'vitest';

const { traceOutputs, assertLiteEditor } = await import(
  new URL('../adapters/nobita/test/viewer-bundles.mjs', import.meta.url).href
);

function graph() {
  const edge = (path: string, kind = 'import-statement') => ({ path, kind });
  const module = (name: string) => ({ ['node_modules/' + name]: { bytesInOutput: 12 } });
  return {
    main: { imports: [edge('common'), edge('editor', 'dynamic-import')], inputs: {} },
    common: { imports: [], inputs: module('@timelinekit/core/dist/index.js') },
    editor: {
      imports: [edge('common'), edge('optional', 'dynamic-import')],
      inputs: module('@nobita/element/dist/editor.js'),
    },
    optional: { imports: [edge('common')], inputs: module('@nobita/element/dist/collaboration.js') },
  };
}

it('counts a shared chunk once and separates nested lazy imports from first reply', () => {
  const { initial, onReply, all, editor } = traceOutputs(graph(), 'main');
  expect([...initial]).toEqual(['main', 'common']);
  expect([...onReply]).toEqual(['main', 'common', 'editor']);
  expect([...all]).toEqual(['main', 'common', 'editor', 'optional']);
  expect([...editor]).toEqual(['editor', 'optional']);
});

it.each(['m3', 'editor-input', 'editor-keyboard', 'rich-doc'])(
  'detects an eager import of %s even without Nobita runtime code',
  (name) => {
    const modules = graph();
    modules.main.inputs = {
      ['node_modules/@timelinekit/nobita-adapter/dist/' + name + '.js']: { bytesInOutput: 1 },
    };
    expect(traceOutputs(modules, 'main').editor.has('main')).toBe(true);
  },
);

it('rejects omitted chunks, orphans, external imports and duplicate physical copies', () => {
  const { optional, ...missing } = graph();
  expect(() => traceOutputs(missing, 'main')).toThrow('unaccounted import');
  expect(() => traceOutputs({ ...graph(), orphan: optional }, 'main')).toThrow('orphan');
  const duplicate = graph();
  duplicate.main.inputs = {
    'other/node_modules/@timelinekit/core/dist/index.js': { bytesInOutput: 42 },
  };
  expect(() => traceOutputs(duplicate, 'main')).toThrow('duplicate module');
  const external = graph();
  Object.assign(external.main.imports[0]!, { external: true });
  expect(() => traceOutputs(external, 'main')).toThrow('external dependency');
});

it('keeps both deferred renderers available beyond the first lite reply', () => {
  const outputs = graph();
  const add = (name: string) => ({ ['node_modules/@nobita/element/dist/' + name + '.js']: { bytesInOutput: 1 } });
  Object.assign(outputs.editor.inputs, add('lite'));
  Object.assign(outputs.optional.inputs, add('table-view'), add('database-view'), add('database-popovers'));
  const check = () => assertLiteEditor(traceOutputs(outputs, 'main'), true);
  expect(check).not.toThrow();
  outputs.editor.imports[1]!.kind = 'import-statement';
  expect(check).toThrow('table-view loaded on reply');
  outputs.editor.imports[1]!.kind = 'dynamic-import';
  outputs.editor.inputs = add('editor');
  expect(check).toThrow('missing lite editor');
  Object.assign(outputs.editor.inputs, add('lite'), add('index'));
  expect(check).toThrow('unexpected standard Nobita entry');
  outputs.editor.inputs = add('lite');
  outputs.optional.inputs = add('table-view');
  expect(check).toThrow('missing database-view');
});
