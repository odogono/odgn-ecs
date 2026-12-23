import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { EDLError } from '@odgn/ecs/edl';
import { StoreError, parseCatalogue, type Component } from '@odgn/ecs/store';

import {
  checkEntry,
  combineChecks,
  formatDiagnosticsJson,
  formatDiagnosticsText,
  indexProject
} from './check';
import {
  compareEntries,
  formatComparisonJson,
  formatComparisonText
} from './compare';
import {
  CONFIG_FILENAME,
  ConfigError,
  findConfig,
  isDirectory,
  loadConfig
} from './config';
import { formatEDL } from './format';
import { displayPath } from './paths';
import type { CheckEntryResult, LoadedConfig } from './types';

export type CliIo = {
  cwd?: string;
  stderr?: (text: string) => void;
  stdin?: () => string | Uint8Array;
  stdout?: (text: string) => void;
};

const HELP = `Usage: edl <command> [options] [files...]

Commands:
  check [options] [files...]          Validate EDL files without opening a World
  compare [options] <left> <right>    Compare effective values of two EDL entry points
  fmt [options] [files...]            Format EDL files in the canonical layout
  lsp [options]                       Start the EDL Language Server over stdio

Options for check:
  -c, --config, --project <path>  Use a specific edl.json file
      --require-catalogue      Exit 2 without a Component catalogue
      --warnings-as-errors     Exit 1 on warnings without changing their severity
      --no-config              Ignore any edl.json configuration file
      --catalogue <path>       Component catalogue JSON file
      --root <name>=<dir>      Named include root (repeatable)
      --json                   Print machine-readable JSON output
  -h, --help                   Show this help message

Options for compare:
      --left-project <path>    Use this edl.json for the left input
      --right-project <path>   Use this edl.json for the right input
      --include-catalogue      Require both catalogues and count catalogue changes
      --include-provenance     Count changes of origin even when values agree
      --check                  Exit 1 when differences are found
      --no-config              Ignore edl.json on both sides
      --root <name>=<dir>      Named include root for both sides (repeatable)
      --left-root <name>=<dir> Named include root for the left entry point
      --right-root <name>=<dir> Named include root for the right entry point
      --json                   Print machine-readable JSON output
  -h, --help                   Show this help message

Options for fmt:
      --check                  Check whether files are formatted without writing
  <file>...                    Format only the named files in place
  -                            Read stdin and write stdout
  -h, --help                   Show this help message

Options for lsp:
      --stdio                  Communicate over stdin/stdout (default)
  -h, --help                   Show this help message

Exit codes:
  0  Success (check found no errors, fmt succeeded, or plain compare finished)
  1  check found errors or warnings treated as errors, compare --check found differences, fmt --check found unformatted files, or fmt refused unsafe or invalid input
  2  Bad usage, unreadable file, invalid configuration/catalogue or invalid compare input
`;

type SharedCliOptions = {
  files: string[];
  help: boolean;
};

type ParsedCheckArgs = SharedCliOptions & {
  catalogue?: string;
  configPath?: string;
  json: boolean;
  noConfig: boolean;
  requireCatalogue: boolean;
  roots: Record<string, string>;
  warningsAsErrors: boolean;
};

type ParsedFmtArgs = SharedCliOptions & {
  check: boolean;
};

const parseSharedArgs = (
  argv: readonly string[],
  handleExtra: (arg: string, takeValue: (flag: string) => string) => boolean
): SharedCliOptions => {
  const result: SharedCliOptions = {
    files: [],
    help: false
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
    const takeValue = (flag: string): string => {
      const value = argv[++i];
      if (value === undefined) {
        throw new ConfigError(`Option ${flag} requires a value.`);
      }
      return value;
    };
    if (handleExtra(arg, takeValue)) {
      continue;
    }
    throw new ConfigError(`Unknown option '${arg}'.`);
  }

  return result;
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
  let configPath: string | undefined;
  let noConfig = false;
  let requireCatalogue = false;
  let warningsAsErrors = false;
  let catalogue: string | undefined;
  let json = false;
  const roots: Record<string, string> = {};

  const shared = parseSharedArgs(argv, (arg, takeValue) => {
    if (arg === '--no-config') {
      noConfig = true;
      return true;
    }
    if (arg === '-c' || arg === '--config' || arg === '--project') {
      configPath = resolve(cwd, takeValue(arg));
      return true;
    }
    if (arg.startsWith('--config=') || arg.startsWith('--project=')) {
      configPath = resolve(cwd, arg.slice(arg.indexOf('=') + 1));
      return true;
    }
    if (arg === '--require-catalogue') {
      requireCatalogue = true;
      return true;
    }
    if (arg === '--warnings-as-errors') {
      warningsAsErrors = true;
      return true;
    }
    if (arg === '--json') {
      json = true;
      return true;
    }
    if (arg === '--catalogue') {
      catalogue = resolve(cwd, takeValue(arg));
      return true;
    }
    if (arg.startsWith('--catalogue=')) {
      catalogue = resolve(cwd, arg.slice('--catalogue='.length));
      return true;
    }
    if (arg === '--root') {
      const [name, dir] = parseRootSpec(takeValue(arg), cwd);
      roots[name] = dir;
      return true;
    }
    if (arg.startsWith('--root=')) {
      const [name, dir] = parseRootSpec(arg.slice('--root='.length), cwd);
      roots[name] = dir;
      return true;
    }
    return false;
  });
  if (configPath && noConfig) {
    throw new ConfigError('Cannot combine --config with --no-config.');
  }

  return {
    ...shared,
    catalogue,
    configPath,
    json,
    noConfig,
    requireCatalogue,
    roots,
    warningsAsErrors
  };
};

const parseFmtArgs = (argv: readonly string[]): ParsedFmtArgs => {
  let check = false;
  const shared = parseSharedArgs(argv, arg => {
    if (arg === '--check') {
      check = true;
      return true;
    }
    return false;
  });
  return { ...shared, check };
};

const resolveDefaultConfig = (
  args: Pick<ParsedCheckArgs, 'noConfig'>,
  cwd: string,
  explicitConfig?: LoadedConfig
): LoadedConfig => {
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
      args.noConfig
        ? 'Pass an EDL file when using --no-config.'
        : `No ${CONFIG_FILENAME} found in or above ${cwd}. Pass an EDL file or select a project with --project path/to/edl.json.`
    );
  }
  if (cfg.entries.length === 0) {
    throw new ConfigError(
      `${cfg.path}: "entries" is empty and no EDL files were passed on the command line.`
    );
  }
  return cfg;
};

// The Store has already validated the shape. Check the original keys because
// normalisation drops misspelled options. Object-valued defaults are user data.
const checkCatalogueFields = (text: string, file: string) => {
  const input = JSON.parse(text) as { components: { columns: object[] }[] };
  const checkKeys = (value: object, allowed: string[], path: string) => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        throw new ConfigError(
          `Invalid catalogue ${file}: unknown field ${path}${key}.`
        );
      }
    }
  };
  checkKeys(input, ['version', 'components'], '');
  for (const [i, component] of input.components.entries()) {
    const path = `components[${i}].`;
    checkKeys(component, ['name', 'buildable', 'play_state', 'columns'], path);
    for (const [j, column] of component.columns.entries()) {
      checkKeys(
        column,
        [
          'name',
          'type',
          'optional',
          'unique',
          'default',
          'index',
          'case_insensitive',
          'on_delete'
        ],
        `${path}columns[${j}].`
      );
    }
  }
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
    checkCatalogueFields(text, abs);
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
  hint?: string;
  roots: Record<string, string>;
};

const buildCheckJobs = (args: ParsedCheckArgs, cwd: string): CheckJob[] => {
  const explicitConfig: LoadedConfig | undefined = args.configPath
    ? loadConfig(args.configPath)
    : undefined;

  if (args.files.length === 0) {
    const cfg = resolveDefaultConfig(args, cwd, explicitConfig);
    return [
      {
        cataloguePath: args.catalogue ?? cfg.catalogue,
        entries: cfg.entries,
        roots: { ...cfg.roots, ...args.roots }
      }
    ];
  }

  const jobs: CheckJob[] = [];
  const indexes = new Map<string, ReturnType<typeof indexProject>>();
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
    const roots = { ...cfg?.roots, ...args.roots };
    let entries = [abs];
    let hint: string | undefined;
    if (cfg) {
      let index = indexes.get(cfg.path);
      if (!index) {
        index = indexProject(cfg.entries, roots);
        indexes.set(cfg.path, index);
      }
      const consumers = index.byFile.get(abs);
      const file = displayPath(abs, cwd);
      if (consumers) {
        entries = [...consumers];
      } else if (index.incomplete.size) {
        // A failed traversal cannot establish that the file stands alone.
        entries = [...index.incomplete];
        const blocked = entries
          .map(entry => displayPath(entry, cwd))
          .join(', ');
        hint = `cannot determine which entries reach ${file}. Checking incomplete entries: ${blocked}.`;
      } else {
        hint = `no configured entry reaches ${file}. Checking it as its own entry.`;
      }
    }
    jobs.push({
      cataloguePath: args.catalogue ?? cfg?.catalogue,
      entries,
      hint,
      roots
    });
  }

  return jobs;
};

type ParsedCompareArgs = {
  check: boolean;
  files: string[];
  help: boolean;
  includeCatalogue: boolean;
  includeProvenance: boolean;
  json: boolean;
  leftProject?: string;
  leftRoots: Record<string, string>;
  noConfig: boolean;
  rightProject?: string;
  rightRoots: Record<string, string>;
  roots: Record<string, string>;
};

const parseCompareArgs = (
  argv: readonly string[],
  cwd: string
): ParsedCompareArgs => {
  const result: ParsedCompareArgs = {
    check: false,
    files: [],
    help: false,
    includeCatalogue: false,
    includeProvenance: false,
    json: false,
    leftRoots: {},
    noConfig: false,
    rightRoots: {},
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
    if (arg === '--check') {
      result.check = true;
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
    if (arg === '--include-catalogue') {
      result.includeCatalogue = true;
      continue;
    }
    if (arg === '--include-provenance') {
      result.includeProvenance = true;
      continue;
    }
    const project = /^--(left|right)-project(?:=(.*))?$/.exec(arg);
    if (project) {
      const file = project[2] ?? takeValue(arg);
      if (!file || file.startsWith('--')) {
        throw new ConfigError(`Expected an edl.json path for ${arg}.`);
      }
      result[project[1] === 'left' ? 'leftProject' : 'rightProject'] = resolve(
        cwd,
        file
      );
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
    if (arg === '--left-root') {
      const [name, dir] = parseRootSpec(takeValue(arg), cwd);
      result.leftRoots[name] = dir;
      continue;
    }
    if (arg.startsWith('--left-root=')) {
      const [name, dir] = parseRootSpec(arg.slice('--left-root='.length), cwd);
      result.leftRoots[name] = dir;
      continue;
    }
    if (arg === '--right-root') {
      const [name, dir] = parseRootSpec(takeValue(arg), cwd);
      result.rightRoots[name] = dir;
      continue;
    }
    if (arg.startsWith('--right-root=')) {
      const [name, dir] = parseRootSpec(arg.slice('--right-root='.length), cwd);
      result.rightRoots[name] = dir;
      continue;
    }
    throw new ConfigError(`Unknown option '${arg}'.`);
  }

  if (result.noConfig && (result.leftProject || result.rightProject)) {
    throw new ConfigError(
      'Cannot combine --no-config with --left-project or --right-project.'
    );
  }
  return result;
};

const resolveCompareSide = (
  rawPath: string,
  cwd: string,
  args: ParsedCompareArgs,
  side: 'left' | 'right'
) => {
  const path = resolve(cwd, rawPath);
  const directory = isDirectory(path);
  const explicit = side === 'left' ? args.leftProject : args.rightProject;
  if (directory && (args.noConfig || explicit)) {
    throw new ConfigError(
      `Pass an EDL file for the ${side} input when using ${explicit ? '--' + side + '-project' : '--no-config'}.`
    );
  }
  const configPath =
    explicit ??
    (directory
      ? join(path, CONFIG_FILENAME)
      : args.noConfig
        ? undefined
        : findConfig(dirname(path)));
  const cfg = configPath ? loadConfig(configPath) : undefined;
  if (directory && cfg?.entries.length !== 1) {
    throw new ConfigError(
      `${configPath}: expected exactly one entry in "entries" when passing a directory to compare (found ${cfg?.entries.length}).`
    );
  }
  const entry = directory ? cfg!.entries[0]! : path;
  assertEntryReadable(entry);
  return {
    cataloguePath: cfg?.catalogue,
    path: entry,
    projectDir: cfg?.dir ?? dirname(entry),
    roots: {
      ...cfg?.roots,
      ...args.roots,
      ...(side === 'left' ? args.leftRoots : args.rightRoots)
    }
  };
};

const runCompareCommand = (
  argv: readonly string[],
  cwd: string,
  stdout: (text: string) => void,
  stderr: (text: string) => void
): number => {
  try {
    const args = parseCompareArgs(argv, cwd);
    if (args.help) {
      stdout(HELP);
      return 0;
    }
    if (args.files.length !== 2) {
      throw new ConfigError(
        `compare expects exactly two entry point paths (got ${args.files.length}).`
      );
    }
    const left = resolveCompareSide(args.files[0]!, cwd, args, 'left');
    const right = resolveCompareSide(args.files[1]!, cwd, args, 'right');
    const cache = new Map<string, Component[]>();
    const catalogue = (path?: string) =>
      path ? loadCatalogueFile(path, cache) : undefined;
    const result = compareEntries(
      { ...left, catalogue: catalogue(left.cataloguePath) },
      { ...right, catalogue: catalogue(right.cataloguePath) },
      {
        cwd,
        includeCatalogue: args.includeCatalogue,
        includeProvenance: args.includeProvenance
      }
    );
    const output = args.json
      ? formatComparisonJson(result)
      : formatComparisonText(result, cwd);
    stdout(output);
    return args.check && result.hasDifferences ? 1 : 0;
  } catch (error) {
    if (error instanceof EDLError) {
      stderr(`edl: invalid input to compare: ${error.message}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr(`edl: ${message}\n`);
    return 2;
  }
};

const runFmtCommand = (
  rest: readonly string[],
  cwd: string,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
  stdin?: () => string | Uint8Array
): number => {
  const args = parseFmtArgs(rest);
  if (args.help) {
    stdout(HELP);
    return 0;
  }

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const formatInput = (input: string | Uint8Array, file?: string): boolean => {
    const label = file ? displayPath(file, cwd) : '<stdin>';
    let original: string;
    try {
      original = typeof input === 'string' ? input : decoder.decode(input);
    } catch {
      throw new ConfigError(`${label}: invalid UTF-8.`);
    }
    const result = formatEDL(original, file ?? label);
    if (!result.ok) {
      stderr(
        `${label}:${result.error.line}:${result.error.column} error [${result.error.kind}]: ${result.error.message}\n`
      );
      return false;
    }
    if (args.check) {
      if (file && result.changed) {
        stdout(`${label}\n`);
      }
      return !result.changed;
    }
    if (!file) {
      stdout(result.formatted);
    } else if (result.changed) {
      writeFileSync(file, result.formatted, 'utf8');
    }
    return true;
  };

  if (args.files.length === 0) {
    throw new ConfigError('Pass individual EDL files or - for stdin.');
  }
  if (args.files.includes('-')) {
    if (args.files.length > 1) {
      throw new ConfigError('Pass stdin (-) alone, without file paths.');
    }
    if (!stdin) {
      throw new ConfigError('Pipe EDL to stdin when using -.');
    }
    return formatInput(stdin()) ? 0 : 1;
  }

  const targets = new Set(args.files.map(file => resolve(cwd, file)));
  for (const file of targets) {
    assertEntryReadable(file);
  }
  let hasFailure = false;
  for (const file of targets) {
    if (!formatInput(readFileSync(file), file)) {
      hasFailure = true;
    }
  }
  return hasFailure ? 1 : 0;
};

/** Parses arguments for `edl lsp` (`--stdio`, `-h`/`--help`). */
export const parseLspArgs = (argv: readonly string[]): { help: boolean } => {
  let help = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--stdio') {
      continue;
    }
    throw new ConfigError(`Unknown option '${arg}'.`);
  }
  return { help };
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
  if (command === 'compare') {
    return runCompareCommand(rest, cwd, stdout, stderr);
  }
  if (command === 'fmt') {
    try {
      return runFmtCommand(rest, cwd, stdout, stderr, io.stdin);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr(`edl: ${message}\n`);
      return 2;
    }
  }
  if (command === 'lsp') {
    try {
      const args = parseLspArgs(rest);
      if (args.help) {
        stdout(HELP);
        return 0;
      }
      stderr(
        "edl: run 'edl lsp' via the CLI executable to start the stdio server.\n"
      );
      return 2;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr(`edl: ${message}\n`);
      return 2;
    }
  }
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
    const checks = new Map<string, CheckEntryResult>();
    for (const job of jobs) {
      if (args.requireCatalogue && !job.cataloguePath) {
        throw new ConfigError(
          `--require-catalogue needs a catalogue for ${job.entries[0]}. Set catalogue in edl.json or pass --catalogue.`
        );
      }
      const catalogue = job.cataloguePath
        ? loadCatalogueFile(job.cataloguePath, catalogueCache)
        : undefined;
      if (job.hint) {
        stderr(`edl: hint: ${job.hint}\n`);
      }
      for (const entry of job.entries) {
        const key = JSON.stringify([entry, job.cataloguePath, job.roots]);
        if (checks.has(key)) {
          continue;
        }
        assertEntryReadable(entry);
        checks.set(
          key,
          checkEntry({ catalogue, path: entry, roots: job.roots })
        );
      }
    }
    const combined = combineChecks([...checks.values()]);
    if (
      args.warningsAsErrors &&
      combined.diagnostics.some(d => d.severity === 'warning')
    ) {
      combined.ok = false;
    }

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
