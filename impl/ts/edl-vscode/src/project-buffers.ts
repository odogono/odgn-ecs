import { basename, resolve } from 'node:path';

import type { TextDocument } from 'vscode';

type BufferDocument = Pick<
  TextDocument,
  'getText' | 'languageId' | 'version'
> & { uri: Pick<TextDocument['uri'], 'scheme' | 'fsPath' | 'toString'> };

/** Sync project inputs without registering EDL editing features for JSON files. */
export const projectBuffers = (
  send: (method: string, params: unknown) => void
) => {
  const sent = new Map<string, number>();
  let catalogues = new Set<string>();

  const close = (uri: string) => {
    if (sent.delete(uri)) {
      send('textDocument/didClose', { textDocument: { uri } });
    }
  };

  const update = (doc: BufferDocument) => {
    if (doc.uri.scheme !== 'file' || doc.languageId === 'edl') {
      return;
    }
    const path = resolve(doc.uri.fsPath);
    const uri = doc.uri.toString();
    if (basename(path) !== 'edl.json' && !catalogues.has(path)) {
      close(uri);
      return;
    }
    const version = doc.version;
    const previous = sent.get(uri);
    if (previous === version) {
      return;
    }
    sent.set(uri, version);
    if (previous === undefined) {
      send('textDocument/didOpen', {
        textDocument: {
          languageId: doc.languageId,
          text: doc.getText(),
          uri,
          version
        }
      });
    } else {
      send('textDocument/didChange', {
        contentChanges: [{ text: doc.getText() }],
        textDocument: { uri, version }
      });
    }
  };
  return {
    close,
    reset() {
      // A restarted server needs didOpen even for unchanged buffer versions.
      sent.clear();
      catalogues.clear();
    },
    setCatalogues(paths: string[], docs: readonly BufferDocument[]) {
      catalogues = new Set(paths.map(path => resolve(path)));
      docs.forEach(update);
    },
    update
  };
};
