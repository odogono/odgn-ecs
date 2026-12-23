import type { EDLDiagnostic } from '@odgn/ecs/edl';

export const CHECK_OUTPUT_VERSION = 1;

export type CheckSeverity = 'error' | 'warning';

export type CheckDiagnostic = EDLDiagnostic & {
  /** Affected entry point. Omitted when the diagnostic applies to every checked entry. */
  entry?: string;
  severity: CheckSeverity;
};

export type CheckEntryResult = {
  diagnostics: CheckDiagnostic[];
  entry: string;
  ok: boolean;
};

export type CheckResult = {
  diagnostics: CheckDiagnostic[];
  entries: string[];
  ok: boolean;
  version: number;
};

export type EdlConfig = {
  catalogue?: string;
  entries?: string[];
  roots?: Record<string, string>;
};

export type LoadedConfig = {
  catalogue?: string;
  dir: string;
  entries: string[];
  path: string;
  roots: Record<string, string>;
};
