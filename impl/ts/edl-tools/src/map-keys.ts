import type { EDLLocation } from '@odgn/ecs/edl';

import type { CheckDiagnostic } from './types';

const isIdentStart = (code: number) =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  code === 0x5f;

const isIdentChar = (code: number) =>
  isIdentStart(code) || (code >= 0x30 && code <= 0x39);

const isDigit = (code: number) => code >= 0x30 && code <= 0x39;

const makeLocator = (text: string, source: string) => {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      lineStarts.push(i + 1);
    }
  }
  return (offset: number): EDLLocation => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const lineStart = lineStarts[lo]!;
    const column = Array.from(text.slice(lineStart, offset)).length + 1;
    return { column, line: lo + 1, source };
  };
};

/**
 * Scans a syntactically valid EDL source string for map literals (`{ ... }`)
 * that repeat a key — both in Component property values and in `def` `json`
 * column defaults — returning one warning per repeated key with the first
 * occurrence in `related`.
 */
export const findDuplicateMapKeys = (
  text: string,
  source: string
): CheckDiagnostic[] => {
  const len = text.length;
  const locate = makeLocator(text, source);
  const warnings: CheckDiagnostic[] = [];
  let pos = 0;

  const skipWsAndComments = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a) {
        pos++;
      } else if (ch === 0x23) {
        // '#' comment to end of line
        while (pos < len && text.charCodeAt(pos) !== 0x0a) {
          pos++;
        }
      } else {
        break;
      }
    }
  };

  const skipHws = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09) {
        pos++;
      } else {
        break;
      }
    }
  };

  const readIdent = (): string | undefined => {
    if (pos >= len || !isIdentStart(text.charCodeAt(pos))) {
      return undefined;
    }
    const start = pos;
    pos++;
    while (pos < len && isIdentChar(text.charCodeAt(pos))) {
      pos++;
    }
    return text.slice(start, pos);
  };

  const readString = (): string | undefined => {
    if (pos >= len) {
      return undefined;
    }
    const quote = text.charCodeAt(pos);
    if (quote !== 0x22 && quote !== 0x27) {
      return undefined;
    }
    pos++;
    let out = '';
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === quote) {
        pos++;
        return out;
      }
      if (ch === 0x5c && pos + 1 < len) {
        const next = text[pos + 1]!;
        if (next === 'n') {
          out += '\n';
          pos += 2;
        } else if (next === 'r') {
          out += '\r';
          pos += 2;
        } else if (next === 't') {
          out += '\t';
          pos += 2;
        } else if (next === '\\') {
          out += '\\';
          pos += 2;
        } else if (
          (quote === 0x22 && next === '"') ||
          (quote === 0x27 && next === "'")
        ) {
          out += next;
          pos += 2;
        } else {
          out += text[pos++]!;
        }
      } else {
        out += text[pos++]!;
      }
    }
    return out;
  };

  const readName = (): string | undefined => readString() ?? readIdent();

  const scanMap = () => {
    pos++; // consume '{'
    const seen = new Map<string, EDLLocation>();
    skipWsAndComments();
    while (pos < len && text.charCodeAt(pos) !== 0x7d) {
      const keyLoc = locate(pos);
      const key = readName();
      if (key === undefined) {
        pos++;
        skipWsAndComments();
        continue;
      }
      const first = seen.get(key);
      if (first) {
        warnings.push({
          ...keyLoc,
          kind: 'duplicate_map_key',
          message: `Map repeats key '${key}'.`,
          related: [first],
          severity: 'warning'
        });
      } else {
        seen.set(key, keyLoc);
      }
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x3a) {
        pos++;
      }
      skipWsAndComments();
      scanValue();
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x2c) {
        pos++;
        skipWsAndComments();
      }
    }
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
    }
  };

  const scanArray = () => {
    pos++; // consume '['
    skipWsAndComments();
    while (pos < len && text.charCodeAt(pos) !== 0x5d) {
      scanValue();
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x2c) {
        pos++;
        skipWsAndComments();
      }
    }
    if (pos < len && text.charCodeAt(pos) === 0x5d) {
      pos++;
    }
  };

  const scanValue = () => {
    skipWsAndComments();
    if (pos >= len) {
      return;
    }
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      scanMap();
      return;
    }
    if (ch === 0x5b) {
      scanArray();
      return;
    }
    if (ch === 0x22 || ch === 0x27) {
      readString();
      return;
    }
    if (ch === 0x24) {
      // Reference: $ident(.(ident|int))*
      pos++;
      readIdent();
      while (pos < len && text.charCodeAt(pos) === 0x2e) {
        pos++;
        if (pos < len && text.charCodeAt(pos) === 0x2d) {
          pos++;
        }
        while (
          pos < len &&
          (isIdentChar(text.charCodeAt(pos)) || isDigit(text.charCodeAt(pos)))
        ) {
          pos++;
        }
      }
      return;
    }
    if (ch === 0x2d || isDigit(ch)) {
      if (ch === 0x2d) {
        pos++;
      }
      while (pos < len && isDigit(text.charCodeAt(pos))) {
        pos++;
      }
      if (pos < len && text.charCodeAt(pos) === 0x2e) {
        pos++;
        while (pos < len && isDigit(text.charCodeAt(pos))) {
          pos++;
        }
      }
      return;
    }
    if (isIdentStart(ch)) {
      readIdent();
      return;
    }
    pos++;
  };

  const skipDefDefaultTail = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x0a || ch === 0x0d || ch === 0x7d || ch === 0x23) {
        break;
      }
      if (ch === 0x22) {
        // Match paired double-quoted segment on the same line, or literal '"'
        const start = pos;
        pos++;
        let closed = false;
        while (pos < len) {
          const inner = text.charCodeAt(pos);
          if (inner === 0x0a || inner === 0x0d) {
            break;
          }
          if (inner === 0x5c && pos + 1 < len) {
            const next = text.charCodeAt(pos + 1);
            if (next !== 0x0a && next !== 0x0d) {
              pos += 2;
              continue;
            }
          }
          if (inner === 0x22) {
            pos++;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed) {
          pos = start + 1;
        }
      } else {
        pos++;
      }
    }
  };

  const scanDefBody = () => {
    pos++; // consume '{'
    skipWsAndComments();
    while (pos < len && text.charCodeAt(pos) !== 0x7d) {
      readIdent(); // column name
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x3a) {
        pos++;
      }
      skipWsAndComments();
      const colType = readIdent();
      // Scan optional flags and optional default on this line
      while (pos < len) {
        skipHws();
        if (pos >= len) {
          break;
        }
        const ch = text.charCodeAt(pos);
        if (ch === 0x0a || ch === 0x0d || ch === 0x7d || ch === 0x23) {
          break;
        }
        const word = readIdent();
        if (word === 'default') {
          skipHws();
          if (
            colType === 'json' &&
            pos < len &&
            (text.charCodeAt(pos) === 0x7b || text.charCodeAt(pos) === 0x5b)
          ) {
            scanValue();
          } else {
            skipDefDefaultTail();
          }
          break;
        }
        if (!word) {
          pos++;
        }
      }
      skipWsAndComments();
    }
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
    }
  };

  const scanDeclarationBody = () => {
    pos++; // consume '{'
    skipWsAndComments();
    while (pos < len && text.charCodeAt(pos) !== 0x7d) {
      readIdent(); // component name
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x7b) {
        pos++;
        skipWsAndComments();
        while (pos < len && text.charCodeAt(pos) !== 0x7d) {
          readIdent(); // property name
          skipWsAndComments();
          if (pos < len && text.charCodeAt(pos) === 0x3a) {
            pos++;
          }
          skipWsAndComments();
          scanValue();
          skipWsAndComments();
        }
        if (pos < len && text.charCodeAt(pos) === 0x7d) {
          pos++;
        }
      } else {
        pos++;
      }
      skipWsAndComments();
    }
    if (pos < len && text.charCodeAt(pos) === 0x7d) {
      pos++;
    }
  };

  skipWsAndComments();
  while (pos < len) {
    const keyword = readIdent();
    if (!keyword) {
      pos++;
      skipWsAndComments();
      continue;
    }
    skipWsAndComments();
    if (keyword === 'include') {
      readString();
    } else if (keyword === 'def') {
      readIdent();
      skipWsAndComments();
      if (pos < len && text.charCodeAt(pos) === 0x7b) {
        scanDefBody();
      }
    } else if (
      keyword === 'atom' ||
      keyword === 'entity' ||
      keyword === 'override'
    ) {
      // Advance past optional name, `was` clause, and `: bases` up to '{'
      while (pos < len && text.charCodeAt(pos) !== 0x7b) {
        if (text.charCodeAt(pos) === 0x22 || text.charCodeAt(pos) === 0x27) {
          readString();
        } else if (text.charCodeAt(pos) === 0x23) {
          skipWsAndComments();
        } else {
          pos++;
        }
      }
      if (pos < len && text.charCodeAt(pos) === 0x7b) {
        scanDeclarationBody();
      }
    }
    skipWsAndComments();
  }

  return warnings;
};
