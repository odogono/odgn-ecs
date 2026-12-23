import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from 'bun:test';

import { projectBuffers } from '../project-buffers';

const document = (file: string) => ({
  getText: () => file,
  languageId: 'json',
  uri: {
    fsPath: resolve(file),
    scheme: 'file',
    toString: () => pathToFileURL(resolve(file)).href
  },
  version: 1
});

test('syncs already open configs and selected catalogues and closes deselected buffers', () => {
  const events: unknown[] = [];
  const buffers = projectBuffers((method, params) =>
    events.push({ method, params })
  );
  const config = document('edl.json');
  const first = document('first.json');
  const second = document('schema.data');
  const docs = [config, first, second, document('package.json')];
  buffers.setCatalogues([first.uri.fsPath], docs);
  buffers.update(first);
  buffers.update({ ...first, getText: () => '{', version: 2 });
  buffers.setCatalogues([second.uri.fsPath], docs);
  buffers.close(second.uri.toString());
  expect(events).toMatchObject([
    {
      method: 'textDocument/didOpen',
      params: { textDocument: { text: 'edl.json' } }
    },
    {
      method: 'textDocument/didOpen',
      params: { textDocument: { text: 'first.json' } }
    },
    {
      method: 'textDocument/didChange',
      params: { contentChanges: [{ text: '{' }] }
    },
    {
      method: 'textDocument/didClose',
      params: { textDocument: { uri: first.uri.toString() } }
    },
    {
      method: 'textDocument/didOpen',
      params: { textDocument: { text: 'schema.data' } }
    },
    {
      method: 'textDocument/didClose',
      params: { textDocument: { uri: second.uri.toString() } }
    }
  ]);
});
