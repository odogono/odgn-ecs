import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { StoreError, parseCatalogue, type Component } from '@odgn/ecs/store';

import {
  checkFiles,
  formatDiagnosticsJson,
  formatDiagnosticsText
} from './check';
import { CONFIG_FILENAME, ConfigError, findConfig, loadConfig } from './config';
import type { CheckResult, LoadedConfig } from './types';

export type CliIo = {
  cwd?: string;
  stderr?: (text: string) => void;
  stdout?: (text: string) => void;
};

const HELP = `Usage: edl <command> [options] [files...]

Commands:
  check [options] [files...]   Validate EDL files without opening a World

Options for check:
  -c, --config <path>          Use a specific edl.json configuration file
      --no-config              Ignore any edl.json configuration file
      --catalogue <path>       Component catalogue JSON file
      --root <name>=<dir>      Named include root (repeatable)
      --json                   Print machine-readable JSON output
  -h, --help                   Show this help message

Exit codes:
  0  No errors found (warnings may be present)
  1  Validation errors found
  2  Bad usage, unreadable entry file or invalid configuration/catalogue
`;

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

type ParsedCheckArgs = {
  catalogue?: string;
  configPath?: string;
  files: string[];
  help: boolean;
  json: boolean;
  noConfig: boolean;
  roots: Record<string, string>;
};

const parseRootSpec = (
  spec: string,
  cwd: string
): [name: string, dir: string] => {
  const eq = spec.indexOf('=');
  if (eq < 2 || eq === spec.length - 1) {
    throw new ConfigError(
      `Invalid --root '${spec}': expected <name>=<dir> with a root name of at least 2 characters.`
    );
  }
  const name = spec.slice(0, eq);
  if (name.includes(':')) {
    throw new ConfigError(
      `Invalid --root '${spec}': root name '${name}' must not contain ':'.`
    );
  }
  const dir = resolve(cwd, spec.slice(eq + 1));
  return [name, dir];
};

const parseCheckArgs = (
  argv: readonly string[],
  cwd: string
): ParsedCheckArgs => {
  const result: ParsedCheckArgs = {
    files: [],
    help: false,
    json: false,
    noConfig: false,
    roots: {}
  };

  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (positionalOnly || !arg.startsWith('-') || arg === '-') {
      result.files.push(arg);
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }
    if (arg === '--json') {
      result.json = true;
      continue;
    }
    if (arg === '--no-config') {
      result.noConfig = true;
      continue;
    }
    const takeValue = (flag: string): string => {
      const value = argv[++i];
      if (value === undefined) {
        throw new ConfigError(`Option ${flag} requires a value.`);
      }
      return value;
    };
    if (arg === '-c' || arg === '--config') {
      result.configPath = resolve(cwd, takeValue(arg));
      continue;
    }
    if (arg.startsWith('--config=')) {
      result.configPath = resolve(cwd, arg.slice('--config='.length));
      continue;
    }
    if (arg === '--catalogue') {
      result.catalogue = resolve(cwd, takeValue(arg));
      continue;
    }
    if (arg.startsWith('--catalogue=')) {
      result.catalogue = resolve(cwd, arg.slice('--catalogue='.length));
      continue;
    }
    if (arg === '--root') {
      const [name, dir] = parseRootSpec(takeValue(arg), cwd);
      result.roots[name] = dir;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const [name, dir] = parseRootSpec(arg.slice('--root='.length), cwd);
      result.roots[name] = dir;
      continue;
    }
    throw new ConfigError(`Unknown option '${arg}'.`);
  }

  if (result.configPath && result.noConfig) {
    throw new ConfigError('Cannot combine --config with --no-config.');
  }
  return result;
};

const loadCatalogueFile = (
  cataloguePath: string,
  cache: Map<string, Component[]>
): Component[] => {
  const abs = resolve(cataloguePath);
  const cached = cache.get(abs);
  if (cached) {
    return cached;
  }
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read catalogue ${abs}: ${reason}`);
  }
  try {
    const parsed = parseCatalogue(text);
    cache.set(abs, parsed.components);
    return parsed.components;
  } catch (error) {
    if (error instanceof StoreError) {
      throw new ConfigError(`Invalid catalogue ${abs}: ${error.message}`);
    }
    throw error;
  }
};

const assertEntryReadable = (entryPath: string) => {
  try {
    const stats = statSync(entryPath);
    if (!stats.isFile()) {
      throw new ConfigError(`Entry '${entryPath}' is not a regular file.`);
    }
    readFileSync(entryPath, 'utf8');
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read entry file ${entryPath}: ${reason}`);
  }
};

type CheckJob = {
  cataloguePath?: string;
  entries: string[];
  roots: Record<string, string>;
};

const buildCheckJobs = (args: ParsedCheckArgs, cwd: string): CheckJob[] => {
  const explicitConfig: LoadedConfig | undefined = args.configPath
    ? loadConfig(args.configPath)
    : undefined;

  if (args.files.length === 0) {
    const cfg =
      explicitConfig ??
      (() => {
        if (args.noConfig) {
          return undefined;
        }
        const found = findConfig(cwd);
        return found ? loadConfig(found) : undefined;
      })();
    if (!cfg) {
      throw new ConfigError(
        `No EDL file given and no ${CONFIG_FILENAME} found above ${cwd}.`
      );
    }
    if (cfg.entries.length === 0) {
      throw new ConfigError(
        `${cfg.path}: "entries" is empty and no EDL files were passed on the command line.`
      );
    }
    return [
      {
        cataloguePath: args.catalogue ?? cfg.catalogue,
        entries: cfg.entries,
        roots: { ...cfg.roots, ...args.roots }
      }
    ];
  }

  const jobs: CheckJob[] = [];
  const configCache = new Map<string, LoadedConfig>();
  const getConfig = (path: string) => {
    let cfg = configCache.get(path);
    if (!cfg) {
      cfg = loadConfig(path);
      configCache.set(path, cfg);
    }
    return cfg;
  };

  for (const rawFile of args.files) {
    const abs = resolve(cwd, rawFile);
    if (isDirectory(abs)) {
      if (args.noConfig) {
        throw new ConfigError(
          `'${rawFile}' is a directory; pass an EDL file when using --no-config.`
        );
      }
      const cfgPath = explicitConfig?.path ?? join(abs, CONFIG_FILENAME);
      const cfg = explicitConfig ?? getConfig(cfgPath);
      if (cfg.entries.length === 0) {
        throw new ConfigError(`${cfg.path}: "entries" is empty.`);
      }
      jobs.push({
        cataloguePath: args.catalogue ?? cfg.catalogue,
        entries: cfg.entries,
        roots: { ...cfg.roots, ...args.roots }
      });
      continue;
    }

    assertEntryReadable(abs);
    const cfg =
      explicitConfig ??
      (() => {
        if (args.noConfig) {
          return undefined;
        }
        const found = findConfig(dirname(abs));
        return found ? getConfig(found) : undefined;
      })();
    jobs.push({
      cataloguePath: args.catalogue ?? cfg?.catalogue,
      entries: [abs],
      roots: { ...(cfg?.roots ?? {}), ...args.roots }
    });
  }

  return jobs;
};

/** Runs the `edl` CLI and returns its POSIX exit status (0, 1 or 2). */
export const runCli = (argv: readonly string[], io: CliIo = {}): number => {
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? (text => process.stdout.write(text));
  const stderr = io.stderr ?? (text => process.stderr.write(text));

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    stdout(HELP);
    return argv.length === 0 ? 2 : 0;
  }

  const [command, ...rest] = argv;
  if (command !== 'check') {
    stderr(`edl: unknown command '${command}'. Run 'edl --help' for usage.\n`);
    return 2;
  }

  try {
    const args = parseCheckArgs(rest, cwd);
    if (args.help) {
      stdout(HELP);
      return 0;
    }

    const jobs = buildCheckJobs(args, cwd);
    const catalogueCache = new Map<string, Component[]>();
    const allEntries: string[] = [];
    const allDiagnostics: CheckResult['diagnostics'] = [];

    for (const job of jobs) {
      for (const entry of job.entries) {
        assertEntryReadable(entry);
      }
      const catalogue = job.cataloguePath
        ? loadCatalogueFile(job.cataloguePath, catalogueCache)
        : undefined;
      const result = checkFiles({
        catalogue,
        entries: job.entries,
        roots: job.roots
      });
      allEntries.push(...result.entries);
      for (const diag of result.diagnostics) {
        allDiagnostics.push(
          diag.entry ? diag : { ...diag, entry: result.entries[0] }
        );
      }
    }

    const multi = allEntries.length > 1;
    const combined: CheckResult = {
      diagnostics: multi
        ? allDiagnostics
        : allDiagnostics.map(({ entry: _entry, ...restDiag }) => restDiag),
      entries: allEntries,
      ok: !allDiagnostics.some(d => d.severity === 'error'),
      version: 1
    };

    const output = args.json
      ? formatDiagnosticsJson(combined)
      : formatDiagnosticsText(combined, cwd);
    if (output) {
      stdout(output);
    }
    return combined.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`edl: ${message}\n`);
    return 2;
  }
};
