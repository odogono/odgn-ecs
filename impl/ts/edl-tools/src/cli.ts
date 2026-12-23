#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { exit } from 'node:process';
import { isatty } from 'node:tty';

import { parseLspArgs, runCli } from './cli-main';
import { startLspServer } from './lsp/server';

const argv = process.argv.slice(2);
if (argv[0] === 'lsp') {
  try {
    const args = parseLspArgs(argv.slice(1));
    if (args.help) {
      exit(runCli(argv));
    }
    startLspServer();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`edl: ${message}\n`);
    exit(2);
  }
} else {
  process.exitCode = runCli(argv, {
    stdin: isatty(0) ? undefined : () => readFileSync(0, 'utf8')
  });
}
