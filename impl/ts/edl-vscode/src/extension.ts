import { join } from 'node:path';

import { Uri, workspace, type ExtensionContext } from 'vscode';
import {
  LanguageClient,
  State,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions
} from 'vscode-languageclient/node';

import { projectBuffers } from './project-buffers';

let client: LanguageClient | undefined;

export const activate = async (context: ExtensionContext): Promise<void> => {
  const serverModule = context.asAbsolutePath(join('dist', 'server.js'));

  const serverOptions: ServerOptions = {
    debug: {
      module: serverModule,
      transport: TransportKind.stdio
    },
    run: {
      module: serverModule,
      transport: TransportKind.stdio
    }
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ language: 'edl', scheme: 'file' }],
    initializationOptions: { edlProjectBuffers: true },
    synchronize: {
      fileEvents: [
        workspace.createFileSystemWatcher('**/*.edl'),
        workspace.createFileSystemWatcher('**/*.json')
      ]
    }
  };

  client = new LanguageClient(
    'edl-lsp',
    'EDL Language Server',
    serverOptions,
    clientOptions
  );
  const active = client;
  const buffers = projectBuffers((method, params) => {
    void active
      .sendNotification(method, params)
      .catch(error => active.error('Cannot sync EDL project input', error));
  });
  context.subscriptions.push(
    active.onDidChangeState(({ newState }) => {
      if (newState === State.Starting) {
        buffers.reset();
      }
    }),
    active.onNotification('edl/catalogues', ({ uris }: { uris: string[] }) =>
      buffers.setCatalogues(
        uris.map(uri => Uri.parse(uri).fsPath),
        workspace.textDocuments
      )
    ),
    workspace.onDidOpenTextDocument(buffers.update),
    workspace.onDidChangeTextDocument(event => buffers.update(event.document)),
    workspace.onDidCloseTextDocument(doc => buffers.close(doc.uri.toString()))
  );
  await active.start();
};

export const deactivate = async (): Promise<void> => {
  if (!client) {
    return;
  }
  const active = client;
  client = undefined;
  await active.stop();
};
