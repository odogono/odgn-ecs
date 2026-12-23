import { join } from 'node:path';

import { workspace, type ExtensionContext } from 'vscode';
import {
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions
} from 'vscode-languageclient/node';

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
    synchronize: {
      fileEvents: [
        workspace.createFileSystemWatcher('**/*.edl'),
        workspace.createFileSystemWatcher('**/edl.json'),
        workspace.createFileSystemWatcher('**/components.json')
      ]
    }
  };

  client = new LanguageClient(
    'edl-lsp',
    'EDL Language Server',
    serverOptions,
    clientOptions
  );
  await client.start();
};

export const deactivate = async (): Promise<void> => {
  if (!client) {
    return;
  }
  const active = client;
  client = undefined;
  await active.stop();
};
