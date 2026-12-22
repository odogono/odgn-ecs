import type { ComposedEntity } from './compose';
import { EDLParseError } from './errors';
import type { EDLLocation, EDLMetadata } from './grammar-types';
import { parse as parseEDL } from './parser';
import { dirname, resolve } from './paths';
import { sha256 } from './sha256';

export type ComponentData = Record<string, Record<string, unknown>>;

/** A definition as parsed: an atom, entity, component def or include */
export type EDLNode = {
  components?: ComponentData;
  extends?: string[];
  id?: string;
  location?: EDLLocation;
  meta?: EDLMetadata;
  /** The file an `include` names */
  path?: string;
  type: string;
  was?: string;
};

/** The hash a world keeps of the EDL it was last built or migrated from */
export const hashEDL = (edl: string): string => sha256(edl);

/** The component that attaches a NorthTalk Script to an atom or entity */
const SCRIPT_COMPONENT = 'script';

export const scriptPath = (owner: ComposedEntity): string | undefined => {
  if (!Object.hasOwn(owner.own[SCRIPT_COMPONENT] ?? {}, 'src')) {
    return undefined;
  }
  // Use the original spelling and the contributing file. An include may
  // already have anchored a relative path in the effective Component.
  const entry = owner.provenance[SCRIPT_COMPONENT]?.src?.winner;
  const src = entry?.value;
  const edlPath = entry?.location.source;
  if (typeof src !== 'string' || src.length === 0) {
    return undefined;
  }
  return edlPath && edlPath !== '<input>'
    ? resolve(dirname(edlPath), src)
    : src;
};

// Peggy counts UTF-16 code units. Diagnostics in both languages count code points.
export const parseNodes = (edl: string, source = '<input>'): EDLNode[] => {
  const lines = edl.split(/\r?\n/);
  const locate = ({ column, line }: { column: number; line: number }) => ({
    column: Array.from((lines[line - 1] ?? '').slice(0, column - 1)).length + 1,
    line,
    source
  });
  try {
    return parseEDL(edl, { locate });
  } catch (error_) {
    const error = error_ as {
      location?: { start: { column: number; line: number } };
      message: string;
    };
    const start = error.location?.start ?? { column: 1, line: 1 };
    const pos = locate(start);
    const text = lines[pos.line - 1] ?? '';
    const chars = Array.from(text);
    const prefix = chars.slice(0, pos.column - 1).join('');
    const rest = chars.slice(pos.column - 1).join('');
    const message =
      prefix.trim() === '' && rest.startsWith('!')
        ? `EDL has no commands, at line ${pos.line}: ${text.trim()}\nwrite the value inline on the entity or atom instead`
        : `EDL syntax error at line ${pos.line}, column ${pos.column}: ${error.message}\n${text}\n${' '.repeat(pos.column - 1)}^`;
    throw new EDLParseError(message, pos);
  }
};
