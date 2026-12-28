import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import {
  generateManifests,
  type ManifestDiagnostic
} from '@odgn/ecs-talk/lean';
import { EDLError, composeEDL } from '@odgn/ecs/edl';
import {
  findConfig,
  loadCatalogueFile,
  loadConfig,
  parseRootSpec
} from '@odgn/edl-tools';

import { readList, readText } from './documents';
import { syncManifests } from './output';

const MESSAGES_VERSION = 1;
const HELP = `Usage: ecs-talk manifest <entry.edl> --out <directory> [options]

  --project, --config, -c <path>  Select edl.json (default: nearest to entry)
  --no-config                    Ignore edl.json
  --catalogue <path>             Override the Component catalogue
  --root <name>=<directory>      Add or replace an include root (repeatable)
  --messages <path>              Versioned Host message declarations
  --world-access <mode>          full (default), read-only or none
  --strict                       Narrow receivers and omit named Elements
  --check                        Compare without writing (exit 1 for differences)
  --help, -h                     Show this help
`;

const posix = (path: string) => path.split(sep).join('/');
const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const diagnostic = (
  { kind, location, message, owner }: ManifestDiagnostic,
  fallback: string
) => {
  const where = location
    ? `${location.source}:${location.line}:${location.column}`
    : fallback;
  const label = owner
    ? ` ${owner.kind} ${'index' in owner ? '#' + owner.index : JSON.stringify(owner.name)}`
    : '';
  return `${where}: ${kind}${label}: ${message}`;
};

const resolveSettings = (args: string[]) => {
  const { positionals, tokens, values } = parseArgs({
    allowPositionals: true,
    args,
    options: {
      catalogue: { type: 'string' },
      check: { type: 'boolean' },
      config: { short: 'c', type: 'string' },
      help: { short: 'h', type: 'boolean' },
      messages: { type: 'string' },
      'no-config': { type: 'boolean' },
      out: { type: 'string' },
      project: { type: 'string' },
      root: { multiple: true, type: 'string' },
      strict: { type: 'boolean' },
      'world-access': { type: 'string' }
    },
    tokens: true
  });
  if (values.help) {
    return;
  }
  const [command, entry] = positionals;
  if (
    command !== 'manifest' ||
    !entry ||
    positionals.length !== 2 ||
    !values.out
  ) {
    throw new Error(HELP);
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') {
      continue;
    }
    const key = token.name === 'config' ? 'project' : token.name;
    if (token.value === '') {
      throw new Error(`Empty value for --${key}`);
    }
    if (seen.has(key) && key !== 'root') {
      throw new Error(`Repeated option --${key}`);
    }
    seen.add(key);
  }
  const project = values.project ?? values.config;
  if (project && values['no-config']) {
    throw new Error('Cannot combine --project with --no-config');
  }
  const worldAccess = values['world-access'] ?? 'full';
  if (
    worldAccess !== 'full' &&
    worldAccess !== 'read-only' &&
    worldAccess !== 'none'
  ) {
    throw new Error('Expected --world-access full, read-only or none');
  }
  const path = join(directoryPath(dirname(resolve(entry))), basename(entry));
  const configPath = values['no-config']
    ? undefined
    : (project ?? findConfig(path));
  const config = configPath ? loadConfig(configPath) : undefined;
  const roots = new Map(Object.entries(config?.roots ?? {}));
  for (const spec of values.root ?? []) {
    roots.set(...parseRootSpec(spec, process.cwd()));
  }
  return {
    catalogue: values.catalogue ?? config?.catalogue,
    check: values.check ?? false,
    messages: values.messages,
    out: resolve(values.out),
    path,
    roots: Object.fromEntries(
      [...roots].map(([name, dir]) => [name, posix(directoryPath(dir))])
    ),
    strict: values.strict,
    worldAccess
  } as const;
};

// An unused root need not exist. Let the reader diagnose missing includes.
const directoryPath = (dir: string) => {
  try {
    return realpathSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return dir;
    }
    throw error;
  }
};

const report = (line: string) => process.stderr.write(line + '\n');

const reportError = (error: unknown) => {
  if (error instanceof EDLError && error.diagnostics.length) {
    for (const d of error.diagnostics) {
      report(`${d.source}:${d.line}:${d.column}: ${d.message}`);
    }
  } else {
    report(`ecs-talk: ${describe(error)}`);
  }
};

// Read independent inputs before deciding whether generation can proceed.
const readInput = <T>(load: () => T) => {
  try {
    return load();
  } catch (error) {
    reportError(error);
    return undefined;
  }
};

export const runCli = (args: string[]): number => {
  try {
    const options = resolveSettings(args);
    if (!options) {
      process.stdout.write(HELP);
      return 0;
    }
    const {
      catalogue,
      check,
      messages,
      out,
      path,
      roots,
      strict,
      worldAccess
    } = options;
    const composition = readInput(() =>
      composeEDL(readText(path), {
        path: posix(path),
        readFile: readText,
        roots
      })
    );
    const components = catalogue
      ? readInput(() => loadCatalogueFile(catalogue))
      : [];
    const declarations = messages
      ? readInput(() =>
          readList(readText(messages), messages, 'messages', MESSAGES_VERSION)
        )
      : [];
    // Empty inputs let the adapter validate the other inputs independently.
    // A failed catalogue cannot establish whether a definition is missing.
    const result = generateManifests(composition ?? composeEDL(''), {
      components,
      messages: declarations,
      strict,
      worldAccess
    });
    for (const d of result.diagnostics) {
      if (!components && d.kind === 'missing_definition') {
        continue;
      }
      report(
        diagnostic(
          d,
          d.kind === 'invalid_message'
            ? (messages ?? path)
            : (catalogue ?? path)
        )
      );
    }
    if (
      !composition ||
      !components ||
      !declarations ||
      result.diagnostics.length
    ) {
      return 2;
    }
    const changes = syncManifests(out, result.manifests, check);
    if (check) {
      for (const line of changes) {
        report(line);
      }
      return changes.length ? 1 : 0;
    }
    const count = result.manifests.length;
    process.stdout.write(
      `${count} Host Manifest${count === 1 ? '' : 's'} in ${out}\n`
    );
    return 0;
  } catch (error) {
    reportError(error);
    return 2;
  }
};
