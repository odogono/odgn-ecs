import { EDLReference, type EDLLocation } from '@odgn/ecs/edl';
import type {
  EDLBlock,
  EDLComponentColumn,
  EDLComponentDef,
  EDLMetadata,
  EDLNode
} from '@odgn/ecs/internal/edl';

export type SourcePosition = {
  /** 1-based Unicode code point column */
  column: number;
  /** 1-based line number */
  line: number;
  /** 0-based UTF-16 code unit offset into `source` */
  offset: number;
};

export type SourceRange = {
  end: SourcePosition;
  start: SourcePosition;
};

export type CommentNode = {
  range: SourceRange;
  /** Full comment text including leading '#', without trailing '\r' or '\n' */
  raw: string;
};

export type TolerantError = {
  message: string;
  range: SourceRange;
};

export type NameNode = {
  kind: 'identifier' | 'string';
  range: SourceRange;
  /** Original source spelling (including quotes when `kind === 'string'`) */
  raw: string;
  /** Unescaped text value */
  value: string;
};

export type StringValueNode = {
  kind: 'string';
  quote: '"' | "'";
  range: SourceRange;
  /** Original source spelling including surrounding quotes and escapes */
  raw: string;
  /** Unescaped text value */
  value: string;
};

export type NumberValueNode = {
  isFloat: boolean;
  kind: 'number';
  range: SourceRange;
  /** Original source spelling */
  raw: string;
  value: number;
};

export type BooleanValueNode = {
  kind: 'boolean';
  range: SourceRange;
  raw: 'false' | 'true';
  value: boolean;
};

export type NullValueNode = {
  kind: 'null';
  range: SourceRange;
  raw: 'null';
  value: null;
};

export type ReferenceValueNode = {
  kind: 'reference';
  /** Reference path as written, starting with '$' */
  path: string;
  range: SourceRange;
  raw: string;
  /** Segments after '$', split on '.' */
  segments: string[];
};

export type ArrayElementNode = {
  commaRange?: SourceRange;
  range: SourceRange;
  value: TolerantValue;
};

export type ArrayValueNode = {
  closeBracketRange?: SourceRange;
  elements: ArrayElementNode[];
  kind: 'array';
  openBracketRange: SourceRange;
  range: SourceRange;
};

export type MapPairNode = {
  colonRange?: SourceRange;
  commaRange?: SourceRange;
  key: NameNode;
  range: SourceRange;
  value?: TolerantValue;
};

export type MapValueNode = {
  closeBraceRange?: SourceRange;
  kind: 'map';
  openBraceRange: SourceRange;
  pairs: MapPairNode[];
  range: SourceRange;
};

export type ErrorValueNode = {
  kind: 'error';
  range: SourceRange;
  raw: string;
};

export type TolerantValue =
  | ArrayValueNode
  | BooleanValueNode
  | ErrorValueNode
  | MapValueNode
  | NullValueNode
  | NumberValueNode
  | ReferenceValueNode
  | StringValueNode;

export type PropertyNode = {
  colonRange?: SourceRange;
  kind: 'property';
  name: NameNode;
  range: SourceRange;
  value?: TolerantValue;
};

export type ComponentNode = {
  closeBraceRange?: SourceRange;
  kind: 'component';
  name: NameNode;
  openBraceRange?: SourceRange;
  properties: PropertyNode[];
  range: SourceRange;
};

export type ColumnFlagKind = 'is_unique' | 'not_null' | 'null';

export type ColumnFlagNode = {
  kind: ColumnFlagKind;
  range: SourceRange;
  raw: string;
};

export type ColumnDefaultNode =
  | {
      keywordRange: SourceRange;
      kind: 'value';
      range: SourceRange;
      value: ArrayValueNode | MapValueNode;
    }
  | {
      keywordRange: SourceRange;
      kind: 'raw';
      parsedValue: unknown;
      range: SourceRange;
      raw: string;
    };

export type ColumnDefNode = {
  colonRange?: SourceRange;
  default?: ColumnDefaultNode;
  flags: ColumnFlagNode[];
  kind: 'column';
  name: NameNode;
  range: SourceRange;
  type?: NameNode;
};

export type IncludeDeclaration = {
  keywordRange: SourceRange;
  kind: 'include';
  path?: StringValueNode;
  range: SourceRange;
};

export type ComponentDefDeclaration = {
  closeBraceRange?: SourceRange;
  columns: ColumnDefNode[];
  keywordRange: SourceRange;
  kind: 'def';
  name?: NameNode;
  openBraceRange?: SourceRange;
  range: SourceRange;
};

export type BasesClause = {
  bases: NameNode[];
  colonRange: SourceRange;
  range: SourceRange;
};

export type WasClause = {
  keywordRange: SourceRange;
  oldName?: NameNode;
  range: SourceRange;
};

export type BlockDeclaration = {
  bases?: BasesClause;
  closeBraceRange?: SourceRange;
  components: ComponentNode[];
  keywordRange: SourceRange;
  kind: 'atom' | 'entity' | 'override';
  name?: NameNode;
  openBraceRange?: SourceRange;
  range: SourceRange;
  was?: WasClause;
};

export type ErrorDeclaration = {
  kind: 'error';
  range: SourceRange;
  raw: string;
};

export type TolerantDeclaration =
  | BlockDeclaration
  | ComponentDefDeclaration
  | ErrorDeclaration
  | IncludeDeclaration;

export type TolerantDocument = {
  comments: CommentNode[];
  declarations: TolerantDeclaration[];
  errors: TolerantError[];
  /** First line break outside a literal, if present. */
  lineEnding?: '\n' | '\r\n';
  source: string;
  sourceName: string;
};

const isIdentStart = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  code === 0x5f;

const isIdentChar = (code: number): boolean =>
  isIdentStart(code) || (code >= 0x30 && code <= 0x39);

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

const isHws = (code: number): boolean => code === 0x20 || code === 0x09;

const isWs = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;

const isFlagEnd = (text: string, offset: number): boolean => {
  if (offset >= text.length) {
    return true;
  }
  const ch = text.charCodeAt(offset);
  return (
    ch === 0x20 ||
    ch === 0x09 ||
    ch === 0x0d ||
    ch === 0x0a ||
    ch === 0x23 ||
    ch === 0x7d
  );
};

/** Counts Unicode code points in `text.slice(start, end)`. */
export const countCodePoints = (
  text: string,
  start = 0,
  end = text.length
): number => {
  let count = 0;
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (
      code >= 0xd8_00 &&
      code <= 0xdb_ff &&
      i + 1 < end &&
      text.charCodeAt(i + 1) >= 0xdc_00 &&
      text.charCodeAt(i + 1) <= 0xdf_ff
    ) {
      i++;
    }
    count++;
  }
  return count;
};

const makePositionLookup = (text: string) => {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      lineStarts.push(i + 1);
    }
  }
  const posAt = (offset: number): SourcePosition => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= clamped) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const lineStart = lineStarts[lo]!;
    return {
      column: countCodePoints(text, lineStart, clamped) + 1,
      line: lo + 1,
      offset: clamped
    };
  };
  const rangeOf = (start: number, end: number): SourceRange => ({
    end: posAt(end),
    start: posAt(start)
  });
  return { posAt, rangeOf };
};

const TOP_LEVEL_KEYWORDS = new Set([
  'atom',
  'def',
  'entity',
  'include',
  'override'
]);

/**
 * Parses EDL source into a lossless, error-recovering syntax tree that keeps
 * the whole source text, all comments, and exact ranges (offsets, 1-based lines
 * and 1-based Unicode code point columns).
 *
 * Never throws on malformed input; syntax issues are recorded in `errors`.
 * Per ADR 0015, the core parser remains the authority on syntax validity.
 */
export const parseTolerant = (
  source: string,
  sourceName = '<input>'
): TolerantDocument => {
  const len = source.length;
  const { rangeOf } = makePositionLookup(source);
  const comments: CommentNode[] = [];
  const errors: TolerantError[] = [];
  let pos = 0;

  const pushError = (message: string, start: number, end = start) => {
    errors.push({ message, range: rangeOf(start, Math.max(start, end)) });
  };

  const readComment = () => {
    const start = pos;
    pos++; // '#'
    while (pos < len && source.charCodeAt(pos) !== 0x0a) {
      pos++;
    }
    const rawEnd =
      pos > start + 1 && source.charCodeAt(pos - 1) === 0x0d ? pos - 1 : pos;
    comments.push({
      range: rangeOf(start, rawEnd),
      raw: source.slice(start, rawEnd)
    });
  };

  let lineEnding: TolerantDocument['lineEnding'];
  const consumeLF = () => {
    lineEnding ??= source[pos - 1] === '\r' ? '\r\n' : '\n';
    pos++;
  };

  const skipTrivia = () => {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x0a) {
        consumeLF();
      } else if (isWs(ch)) {
        pos++;
      } else if (ch === 0x23) {
        readComment();
      } else {
        break;
      }
    }
  };

  const skipHws = (): number => {
    const start = pos;
    while (pos < len && isHws(source.charCodeAt(pos))) {
      pos++;
    }
    return pos - start;
  };

  const peekWordAt = (offset: number): string | undefined => {
    if (offset >= len || !isIdentStart(source.charCodeAt(offset))) {
      return undefined;
    }
    let end = offset + 1;
    while (end < len && isIdentChar(source.charCodeAt(end))) {
      end++;
    }
    return source.slice(offset, end);
  };

  /**
   * Returns true if `pos` clearly starts a new top-level declaration at the
   * beginning of a line (used to recover from unclosed `{` blocks without
   * misinterpreting valid components named e.g. `entity {}`).
   */
  const looksLikeTopLevelStart = (): boolean => {
    const word = peekWordAt(pos);
    if (!word || !TOP_LEVEL_KEYWORDS.has(word)) {
      return false;
    }
    let cursor = pos + word.length;
    if (cursor >= len || !isHws(source.charCodeAt(cursor))) {
      return false;
    }
    while (cursor < len && isHws(source.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= len) {
      return false;
    }
    const ch = source.charCodeAt(cursor);
    if (word === 'include') {
      return ch === 0x22 || ch === 0x27;
    }
    if (word === 'def') {
      return isIdentStart(ch);
    }
    if (word === 'atom' || word === 'entity' || word === 'override') {
      return isIdentStart(ch) || ch === 0x22 || ch === 0x27;
    }
    return false;
  };

  const parseIdentifier = (): NameNode | undefined => {
    if (pos >= len || !isIdentStart(source.charCodeAt(pos))) {
      return undefined;
    }
    const start = pos;
    pos++;
    while (pos < len && isIdentChar(source.charCodeAt(pos))) {
      pos++;
    }
    const raw = source.slice(start, pos);
    return { kind: 'identifier', range: rangeOf(start, pos), raw, value: raw };
  };

  const parseString = (): StringValueNode | undefined => {
    if (pos >= len) {
      return undefined;
    }
    const quoteCode = source.charCodeAt(pos);
    if (quoteCode !== 0x22 && quoteCode !== 0x27) {
      return undefined;
    }
    const quote: '"' | "'" = quoteCode === 0x22 ? '"' : "'";
    const start = pos;
    pos++;
    let value = '';
    let closed = false;
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === quoteCode) {
        pos++;
        closed = true;
        break;
      }
      if (ch === 0x5c) {
        if (pos + 1 >= len) {
          pushError('Unterminated escape sequence in string.', pos, len);
          pos++;
          break;
        }
        const next = source[pos + 1]!;
        if (next === 'n') {
          value += '\n';
          pos += 2;
        } else if (next === 'r') {
          value += '\r';
          pos += 2;
        } else if (next === 't') {
          value += '\t';
          pos += 2;
        } else if (next === '\\') {
          value += '\\';
          pos += 2;
        } else if (next === quote) {
          value += quote;
          pos += 2;
        } else {
          pushError(
            `Invalid escape sequence '\\${next}' in string.`,
            pos,
            pos + 2
          );
          value += next;
          pos += 2;
        }
      } else {
        value += source[pos++]!;
      }
    }
    if (!closed) {
      pushError('Unterminated string literal.', pos, pos);
    }
    return {
      kind: 'string',
      quote,
      range: rangeOf(start, pos),
      raw: source.slice(start, pos),
      value
    };
  };

  const parseName = (): NameNode | undefined => {
    const str = parseString();
    if (str) {
      return {
        kind: 'string',
        range: str.range,
        raw: str.raw,
        value: str.value
      };
    }
    return parseIdentifier();
  };

  const parseReference = (): ReferenceValueNode => {
    const start = pos;
    pos++; // '$'
    const segments: string[] = [];
    const head = parseIdentifier();
    if (!head) {
      pushError("Expected identifier after '$'.", pos, pos);
      const raw = source.slice(start, pos);
      return {
        kind: 'reference',
        path: raw,
        range: rangeOf(start, pos),
        raw,
        segments
      };
    }
    segments.push(head.value);
    while (pos < len && source.charCodeAt(pos) === 0x2e) {
      const dotPos = pos;
      pos++; // '.'
      const segStart = pos;
      if (pos < len && isIdentStart(source.charCodeAt(pos))) {
        const seg = parseIdentifier()!;
        segments.push(seg.value);
      } else if (
        pos < len &&
        (isDigit(source.charCodeAt(pos)) ||
          (source.charCodeAt(pos) === 0x2d &&
            pos + 1 < len &&
            isDigit(source.charCodeAt(pos + 1))))
      ) {
        if (source.charCodeAt(pos) === 0x2d) {
          pos++;
        }
        while (pos < len && isDigit(source.charCodeAt(pos))) {
          pos++;
        }
        segments.push(source.slice(segStart, pos));
      } else {
        if (pos < len && source.charCodeAt(pos) === 0x2d) {
          pos++;
          pushError("Expected integer after '-' in reference path.", pos, pos);
        } else {
          pushError(
            "Expected identifier or integer after '.' in reference path.",
            dotPos + 1,
            dotPos + 1
          );
        }
        break;
      }
    }
    const raw = source.slice(start, pos);
    return {
      kind: 'reference',
      path: raw,
      range: rangeOf(start, pos),
      raw,
      segments
    };
  };

  const parseNumber = (): NumberValueNode | undefined => {
    const start = pos;
    let cursor = pos;
    if (cursor < len && source.charCodeAt(cursor) === 0x2d) {
      cursor++;
    }
    const digitsStart = cursor;
    while (cursor < len && isDigit(source.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor === digitsStart) {
      return undefined;
    }
    let isFloat = false;
    if (
      cursor + 1 < len &&
      source.charCodeAt(cursor) === 0x2e &&
      isDigit(source.charCodeAt(cursor + 1))
    ) {
      isFloat = true;
      cursor++; // '.'
      while (cursor < len && isDigit(source.charCodeAt(cursor))) {
        cursor++;
      }
    }
    pos = cursor;
    const raw = source.slice(start, pos);
    return {
      isFloat,
      kind: 'number',
      range: rangeOf(start, pos),
      raw,
      value: isFloat ? Number.parseFloat(raw) : Number.parseInt(raw, 10)
    };
  };

  const parseArray = (): ArrayValueNode => {
    const start = pos;
    const openBracketRange = rangeOf(pos, pos + 1);
    pos++; // '['
    const elements: ArrayElementNode[] = [];
    let closeBracketRange: SourceRange | undefined;

    skipTrivia();
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x5d) {
        closeBracketRange = rangeOf(pos, pos + 1);
        pos++;
        break;
      }
      if (ch === 0x7d) {
        pushError("Expected ']' before '}'.", pos, pos + 1);
        break;
      }
      if (looksLikeTopLevelStart()) {
        pushError("Expected ']' to close list.", pos, pos);
        break;
      }
      if (ch === 0x2c) {
        pushError("Unexpected ',' in list.", pos, pos + 1);
        pos++;
        skipTrivia();
        continue;
      }

      const value = parseValue();
      if (!value) {
        const errStart = pos;
        pos++;
        pushError(
          `Unexpected character '${source[errStart]}' in list.`,
          errStart,
          pos
        );
        skipTrivia();
        continue;
      }

      skipTrivia();
      let commaRange: SourceRange | undefined;
      if (pos < len && source.charCodeAt(pos) === 0x2c) {
        commaRange = rangeOf(pos, pos + 1);
        pos++;
        skipTrivia();
      }
      elements.push({
        commaRange,
        range: {
          end: commaRange ? commaRange.end : value.range.end,
          start: value.range.start
        },
        value
      });
    }

    if (!closeBracketRange && pos >= len) {
      pushError("Expected ']' to close list.", pos, pos);
    }

    return {
      closeBracketRange,
      elements,
      kind: 'array',
      openBracketRange,
      range: rangeOf(start, pos)
    };
  };

  const parseMap = (): MapValueNode => {
    const start = pos;
    const openBraceRange = rangeOf(pos, pos + 1);
    pos++; // '{'
    const pairs: MapPairNode[] = [];
    let closeBraceRange: SourceRange | undefined;

    skipTrivia();
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x7d) {
        closeBraceRange = rangeOf(pos, pos + 1);
        pos++;
        break;
      }
      if (ch === 0x5d) {
        pushError("Expected '}' before ']'.", pos, pos + 1);
        break;
      }
      if (looksLikeTopLevelStart()) {
        pushError("Expected '}' to close map.", pos, pos);
        break;
      }
      if (ch === 0x2c) {
        pushError("Unexpected ',' in map.", pos, pos + 1);
        pos++;
        skipTrivia();
        continue;
      }

      const key = parseName();
      if (!key) {
        const errStart = pos;
        pos++;
        pushError(
          `Expected map key but found '${source[errStart]}'.`,
          errStart,
          pos
        );
        skipTrivia();
        continue;
      }

      skipTrivia();
      let colonRange: SourceRange | undefined;
      if (pos < len && source.charCodeAt(pos) === 0x3a) {
        colonRange = rangeOf(pos, pos + 1);
        pos++;
      } else {
        pushError(`Expected ':' after map key '${key.value}'.`, pos, pos);
      }

      let value: TolerantValue | undefined;
      if (colonRange) {
        skipTrivia();
        if (
          pos < len &&
          source.charCodeAt(pos) !== 0x7d &&
          source.charCodeAt(pos) !== 0x2c
        ) {
          value = parseValue();
          if (!value) {
            pushError(`Expected value for map key '${key.value}'.`, pos, pos);
          }
        } else {
          pushError(`Expected value for map key '${key.value}'.`, pos, pos);
        }
      }

      skipTrivia();
      let commaRange: SourceRange | undefined;
      if (pos < len && source.charCodeAt(pos) === 0x2c) {
        commaRange = rangeOf(pos, pos + 1);
        pos++;
        skipTrivia();
      }
      const endPos =
        commaRange?.end ?? value?.range.end ?? colonRange?.end ?? key.range.end;
      pairs.push({
        colonRange,
        commaRange,
        key,
        range: { end: endPos, start: key.range.start },
        value
      });
    }

    if (!closeBraceRange && pos >= len) {
      pushError("Expected '}' to close map.", pos, pos);
    }

    return {
      closeBraceRange,
      kind: 'map',
      openBraceRange,
      pairs,
      range: rangeOf(start, pos)
    };
  };

  const parseValue = (): TolerantValue | undefined => {
    if (pos >= len) {
      return undefined;
    }
    const ch = source.charCodeAt(pos);
    if (ch === 0x7b) {
      return parseMap();
    }
    if (ch === 0x24) {
      return parseReference();
    }
    if (ch === 0x5b) {
      return parseArray();
    }
    if (ch === 0x22 || ch === 0x27) {
      return parseString();
    }
    if (ch === 0x2d || isDigit(ch)) {
      const num = parseNumber();
      if (num) {
        return num;
      }
      const errStart = pos;
      pos++;
      pushError("Expected number after '-'.", errStart, pos);
      return { kind: 'error', range: rangeOf(errStart, pos), raw: '-' };
    }
    if (isIdentStart(ch)) {
      const start = pos;
      if (source.startsWith('true', pos)) {
        pos += 4;
        return {
          kind: 'boolean',
          range: rangeOf(start, pos),
          raw: 'true',
          value: true
        };
      }
      if (source.startsWith('false', pos)) {
        pos += 5;
        return {
          kind: 'boolean',
          range: rangeOf(start, pos),
          raw: 'false',
          value: false
        };
      }
      if (source.startsWith('null', pos)) {
        pos += 4;
        return {
          kind: 'null',
          range: rangeOf(start, pos),
          raw: 'null',
          value: null
        };
      }
    }
    return undefined;
  };

  const parseProperty = (): PropertyNode | undefined => {
    const name = parseIdentifier();
    if (!name) {
      return undefined;
    }
    const afterName = pos;
    skipTrivia();
    let colonRange: SourceRange | undefined;
    if (pos < len && source.charCodeAt(pos) === 0x3a) {
      colonRange = rangeOf(pos, pos + 1);
      pos++;
    } else {
      pushError(`Expected ':' after property '${name.value}'.`, afterName);
      return {
        kind: 'property',
        name,
        range: name.range
      };
    }

    skipTrivia();
    let value: TolerantValue | undefined;
    if (pos < len && source.charCodeAt(pos) !== 0x7d) {
      value = parseValue();
      if (!value) {
        pushError(`Expected value for property '${name.value}'.`, pos, pos);
      }
    } else {
      pushError(`Expected value for property '${name.value}'.`, pos, pos);
    }

    const endPos = value?.range.end ?? colonRange.end;
    return {
      colonRange,
      kind: 'property',
      name,
      range: { end: endPos, start: name.range.start },
      value
    };
  };

  const parseComponent = (): ComponentNode | undefined => {
    const name = parseIdentifier();
    if (!name) {
      return undefined;
    }
    const afterName = pos;
    skipTrivia();
    if (pos >= len || source.charCodeAt(pos) !== 0x7b) {
      pushError(`Expected '{' after component '${name.value}'.`, afterName);
      return {
        kind: 'component',
        name,
        properties: [],
        range: name.range
      };
    }

    const openBraceRange = rangeOf(pos, pos + 1);
    pos++; // '{'
    const properties: PropertyNode[] = [];
    let closeBraceRange: SourceRange | undefined;

    skipTrivia();
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x7d) {
        closeBraceRange = rangeOf(pos, pos + 1);
        pos++;
        break;
      }
      if (looksLikeTopLevelStart()) {
        pushError(`Expected '}' to close component '${name.value}'.`, pos, pos);
        break;
      }
      const prop = parseProperty();
      if (!prop) {
        const errStart = pos;
        pos++;
        pushError(
          `Unexpected character '${source[errStart]}' in component '${name.value}'.`,
          errStart,
          pos
        );
      } else {
        properties.push(prop);
      }
      skipTrivia();
    }

    if (!closeBraceRange && pos >= len) {
      pushError(`Expected '}' to close component '${name.value}'.`, pos, pos);
    }

    return {
      closeBraceRange,
      kind: 'component',
      name,
      openBraceRange,
      properties,
      range: rangeOf(name.range.start.offset, pos)
    };
  };

  const parseDefaultTail = (): { range: SourceRange; raw: string } | null => {
    if (pos >= len) {
      return null;
    }
    const first = source.charCodeAt(pos);
    if (
      isHws(first) ||
      first === 0x23 ||
      first === 0x0d ||
      first === 0x0a ||
      first === 0x7d
    ) {
      return null;
    }
    const start = pos;
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x23 || ch === 0x0d || ch === 0x0a || ch === 0x7d) {
        break;
      }
      if (ch === 0x22) {
        // Match paired double-quoted segment on the same line, or fall back to
        // a single literal '"' (matches `edl.peggy` DefaultChars).
        const quoteStart = pos;
        pos++;
        let closed = false;
        while (pos < len) {
          const inner = source.charCodeAt(pos);
          if (inner === 0x0d || inner === 0x0a) {
            break;
          }
          if (inner === 0x5c && pos + 1 < len) {
            const next = source.charCodeAt(pos + 1);
            if (next !== 0x0d && next !== 0x0a) {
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
          pos = quoteStart + 1;
        }
      } else {
        pos++;
      }
    }
    let trimmedEnd = pos;
    while (trimmedEnd > start && isHws(source.charCodeAt(trimmedEnd - 1))) {
      trimmedEnd--;
    }
    if (trimmedEnd === start) {
      return null;
    }
    return {
      range: rangeOf(start, trimmedEnd),
      raw: source.slice(start, trimmedEnd)
    };
  };

  const skipToDefColumnEnd = () => {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x23 || ch === 0x0d || ch === 0x0a || ch === 0x7d) {
        break;
      }
      pos++;
    }
  };

  const consumeColumnLineEnd = () => {
    skipHws();
    if (pos < len && source.charCodeAt(pos) === 0x23) {
      readComment();
    }
    if (pos < len && source.charCodeAt(pos) === 0x0d) {
      pos++;
    }
    if (source.charCodeAt(pos) === 0x0a) {
      consumeLF();
    }
  };

  const parseColumnLine = (): ColumnDefNode | undefined => {
    const name = parseIdentifier();
    if (!name) {
      return undefined;
    }
    const startOffset = name.range.start.offset;
    skipTrivia();
    let colonRange: SourceRange | undefined;
    if (pos < len && source.charCodeAt(pos) === 0x3a) {
      colonRange = rangeOf(pos, pos + 1);
      pos++;
    } else {
      pushError(`Expected ':' after column name '${name.value}'.`, pos, pos);
      skipToDefColumnEnd();
      const endOffset = pos;
      consumeColumnLineEnd();
      return {
        flags: [],
        kind: 'column',
        name,
        range: rangeOf(startOffset, endOffset)
      };
    }

    skipTrivia();
    const type = parseIdentifier();
    if (!type) {
      pushError(`Expected type for column '${name.value}'.`, pos, pos);
      skipToDefColumnEnd();
      const endOffset = pos;
      consumeColumnLineEnd();
      return {
        colonRange,
        flags: [],
        kind: 'column',
        name,
        range: rangeOf(startOffset, endOffset)
      };
    }

    const flags: ColumnFlagNode[] = [];
    let colDefault: ColumnDefaultNode | undefined;
    let lastEndOffset = type.range.end.offset;

    for (;;) {
      const hwsStart = pos;
      const hwsCount = skipHws();
      if (pos >= len) {
        break;
      }
      const ch = source.charCodeAt(pos);
      if (ch === 0x23 || ch === 0x0d || ch === 0x0a || ch === 0x7d) {
        break;
      }
      if (hwsCount === 0) {
        pushError(
          `Unexpected character '${source[pos]}' in column '${name.value}'.`,
          pos,
          pos + 1
        );
        skipToDefColumnEnd();
        break;
      }

      if (source.startsWith('not', pos) && isFlagEnd(source, pos + 3)) {
        const flagStart = pos;
        pos += 3;
        const innerHws = skipHws();
        if (
          innerHws > 0 &&
          source.startsWith('null', pos) &&
          isFlagEnd(source, pos + 4)
        ) {
          pos += 4;
          flags.push({
            kind: 'not_null',
            range: rangeOf(flagStart, pos),
            raw: source.slice(flagStart, pos)
          });
          lastEndOffset = pos;
          continue;
        }
        pushError("Expected 'null' after 'not'.", pos, pos);
        skipToDefColumnEnd();
        break;
      }

      if (source.startsWith('null', pos) && isFlagEnd(source, pos + 4)) {
        const flagStart = pos;
        pos += 4;
        flags.push({
          kind: 'null',
          range: rangeOf(flagStart, pos),
          raw: 'null'
        });
        lastEndOffset = pos;
        continue;
      }

      if (source.startsWith('is_unique', pos) && isFlagEnd(source, pos + 9)) {
        const flagStart = pos;
        pos += 9;
        flags.push({
          kind: 'is_unique',
          range: rangeOf(flagStart, pos),
          raw: 'is_unique'
        });
        lastEndOffset = pos;
        continue;
      }

      if (source.startsWith('default', pos) && isFlagEnd(source, pos + 7)) {
        const kwStart = pos;
        const keywordRange = rangeOf(kwStart, kwStart + 7);
        pos += 7;
        const defHws = skipHws();
        if (defHws === 0 || pos >= len) {
          pushError("Expected default value after 'default'.", pos, pos);
          skipToDefColumnEnd();
          break;
        }
        const nextCh = source.charCodeAt(pos);
        if (
          nextCh === 0x23 ||
          nextCh === 0x0d ||
          nextCh === 0x0a ||
          nextCh === 0x7d
        ) {
          pushError("Expected default value after 'default'.", pos, pos);
          break;
        }
        if (type.value === 'json' && (nextCh === 0x7b || nextCh === 0x5b)) {
          const val = nextCh === 0x7b ? parseMap() : parseArray();
          colDefault = {
            keywordRange,
            kind: 'value',
            range: { end: val.range.end, start: keywordRange.start },
            value: val
          };
          lastEndOffset = val.range.end.offset;
        } else {
          const tail = parseDefaultTail();
          if (!tail) {
            pushError("Expected default value after 'default'.", pos, pos);
            skipToDefColumnEnd();
            break;
          }
          let parsedValue: unknown = tail.raw;
          if (type.value === 'json') {
            try {
              parsedValue = JSON.parse(tail.raw);
            } catch {
              parsedValue = tail.raw;
            }
          }
          colDefault = {
            keywordRange,
            kind: 'raw',
            parsedValue,
            range: { end: tail.range.end, start: keywordRange.start },
            raw: tail.raw
          };
          lastEndOffset = tail.range.end.offset;
        }

        // After default, only HWS*, optional Comment, and LineBreak / '}' may follow
        skipHws();
        if (pos < len) {
          const afterCh = source.charCodeAt(pos);
          if (
            afterCh !== 0x23 &&
            afterCh !== 0x0d &&
            afterCh !== 0x0a &&
            afterCh !== 0x7d
          ) {
            pushError(
              `Unexpected token after default value in column '${name.value}'.`,
              pos,
              pos + 1
            );
            skipToDefColumnEnd();
          }
        }
        break;
      }

      pushError(
        `Unexpected token in column '${name.value}'.`,
        pos,
        hwsStart + hwsCount + 1
      );
      skipToDefColumnEnd();
      break;
    }

    consumeColumnLineEnd();
    return {
      colonRange,
      default: colDefault,
      flags,
      kind: 'column',
      name,
      range: rangeOf(startOffset, lastEndOffset),
      type
    };
  };

  const parseDefDeclaration = (
    keywordRange: SourceRange
  ): ComponentDefDeclaration => {
    const startOffset = keywordRange.start.offset;
    const hws = skipHws();
    let name: NameNode | undefined;
    if (hws > 0) {
      name = parseIdentifier();
    }
    if (!name) {
      pushError("Expected component name after 'def'.", pos, pos);
    }

    skipTrivia();
    let openBraceRange: SourceRange | undefined;
    const columns: ColumnDefNode[] = [];
    let closeBraceRange: SourceRange | undefined;

    if (pos < len && source.charCodeAt(pos) === 0x7b) {
      openBraceRange = rangeOf(pos, pos + 1);
      pos++; // '{'
      skipTrivia();
      while (pos < len) {
        const ch = source.charCodeAt(pos);
        if (ch === 0x7d) {
          closeBraceRange = rangeOf(pos, pos + 1);
          pos++;
          break;
        }
        if (looksLikeTopLevelStart()) {
          pushError("Expected '}' to close 'def' block.", pos, pos);
          break;
        }
        const col = parseColumnLine();
        if (!col) {
          const errStart = pos;
          skipToDefColumnEnd();
          if (pos === errStart) {
            pos++;
          }
          pushError(
            "Expected column declaration inside 'def' block.",
            errStart,
            pos
          );
          consumeColumnLineEnd();
        } else {
          columns.push(col);
        }
        skipTrivia();
      }
      if (!closeBraceRange && pos >= len) {
        pushError("Expected '}' to close 'def' block.", pos, pos);
      }
    } else {
      pushError("Expected '{' to open 'def' block.", pos, pos);
    }

    return {
      closeBraceRange,
      columns,
      keywordRange,
      kind: 'def',
      name,
      openBraceRange,
      range: rangeOf(startOffset, pos)
    };
  };

  const parseIncludeDeclaration = (
    keywordRange: SourceRange
  ): IncludeDeclaration => {
    const startOffset = keywordRange.start.offset;
    const hws = skipHws();
    let path: StringValueNode | undefined;
    if (hws > 0) {
      path = parseString();
    }
    if (!path) {
      pushError("Expected quoted file path after 'include'.", pos, pos);
    }
    return {
      keywordRange,
      kind: 'include',
      path,
      range: rangeOf(startOffset, path ? path.range.end.offset : pos)
    };
  };

  const parseBasesClause = (): BasesClause => {
    const colonStart = pos;
    const colonRange = rangeOf(pos, pos + 1);
    pos++; // ':'
    const bases: NameNode[] = [];
    skipTrivia();
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x7b || ch === 0x7d) {
        break;
      }
      if (looksLikeTopLevelStart()) {
        break;
      }
      const base = parseName();
      if (!base) {
        break;
      }
      bases.push(base);
      skipTrivia();
    }
    if (bases.length === 0) {
      pushError("Expected base Atom name after ':'.", pos, pos);
    }
    const endPos = bases.length > 0 ? bases.at(-1)!.range.end : colonRange.end;
    return {
      bases,
      colonRange,
      range: { end: endPos, start: rangeOf(colonStart, colonStart).start }
    };
  };

  const parseBlockBody = (
    kind: 'atom' | 'entity' | 'override',
    components: ComponentNode[]
  ): { closeBraceRange?: SourceRange; openBraceRange?: SourceRange } => {
    if (pos >= len || source.charCodeAt(pos) !== 0x7b) {
      pushError(`Expected '{' to open ${kind} block.`, pos, pos);
      return {};
    }
    const openBraceRange = rangeOf(pos, pos + 1);
    pos++; // '{'
    let closeBraceRange: SourceRange | undefined;

    skipTrivia();
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x7d) {
        closeBraceRange = rangeOf(pos, pos + 1);
        pos++;
        break;
      }
      if (looksLikeTopLevelStart()) {
        pushError(`Expected '}' to close ${kind} block.`, pos, pos);
        break;
      }
      const comp = parseComponent();
      if (!comp) {
        const errStart = pos;
        pos++;
        pushError(
          `Unexpected character '${source[errStart]}' in ${kind} block.`,
          errStart,
          pos
        );
      } else {
        components.push(comp);
      }
      skipTrivia();
    }

    if (!closeBraceRange && pos >= len) {
      pushError(`Expected '}' to close ${kind} block.`, pos, pos);
    }
    return { closeBraceRange, openBraceRange };
  };

  const parseBlockDeclaration = (
    kind: 'atom' | 'entity' | 'override',
    keywordRange: SourceRange
  ): BlockDeclaration => {
    const startOffset = keywordRange.start.offset;
    let name: NameNode | undefined;
    let was: WasClause | undefined;
    let bases: BasesClause | undefined;

    const hws = skipHws();
    if (kind === 'entity') {
      // Anonymous entity: `entity _ '{'`
      const savedPos = pos;
      const savedComments = comments.length;
      skipTrivia();
      if (pos < len && source.charCodeAt(pos) === 0x7b) {
        const components: ComponentNode[] = [];
        const { closeBraceRange, openBraceRange } = parseBlockBody(
          kind,
          components
        );
        return {
          closeBraceRange,
          components,
          keywordRange,
          kind,
          openBraceRange,
          range: rangeOf(startOffset, pos)
        };
      }
      // Restore to right after horizontal whitespace for named entity
      pos = savedPos;
      comments.length = savedComments;
    }

    if (hws > 0) {
      name = parseName();
    }
    if (!name) {
      pushError(`Expected name after '${kind}'.`, pos, pos);
    }

    if (kind === 'entity' && name) {
      const beforeWasHws = pos;
      const wasHws = skipHws();
      if (wasHws > 0 && peekWordAt(pos) === 'was') {
        const kwStart = pos;
        const wasKwRange = rangeOf(kwStart, kwStart + 3);
        pos += 3;
        const afterWasHws = skipHws();
        let oldName: NameNode | undefined;
        if (afterWasHws > 0) {
          oldName = parseName();
        }
        if (!oldName) {
          pushError("Expected previous name after 'was'.", pos, pos);
        }
        was = {
          keywordRange: wasKwRange,
          oldName,
          range: {
            end: oldName ? oldName.range.end : wasKwRange.end,
            start: wasKwRange.start
          }
        };
      } else {
        pos = beforeWasHws;
      }
    }

    skipTrivia();
    if (
      (kind === 'atom' || kind === 'entity') &&
      pos < len &&
      source.charCodeAt(pos) === 0x3a
    ) {
      bases = parseBasesClause();
      skipTrivia();
    }

    const components: ComponentNode[] = [];
    const { closeBraceRange, openBraceRange } = parseBlockBody(
      kind,
      components
    );

    return {
      bases,
      closeBraceRange,
      components,
      keywordRange,
      kind,
      name,
      openBraceRange,
      range: rangeOf(startOffset, pos),
      was
    };
  };

  const declarations: TolerantDeclaration[] = [];
  skipTrivia();
  while (pos < len) {
    const word = peekWordAt(pos);
    if (word && TOP_LEVEL_KEYWORDS.has(word)) {
      const kwStart = pos;
      pos += word.length;
      const keywordRange = rangeOf(kwStart, pos);
      if (word === 'include') {
        declarations.push(parseIncludeDeclaration(keywordRange));
      } else if (word === 'def') {
        declarations.push(parseDefDeclaration(keywordRange));
      } else {
        declarations.push(
          parseBlockDeclaration(
            word as 'atom' | 'entity' | 'override',
            keywordRange
          )
        );
      }
    } else {
      const errStart = pos;
      // Consume unexpected content up to the next top-level keyword or newline
      while (pos < len) {
        const ch = source.charCodeAt(pos);
        if (ch === 0x0a || ch === 0x23) {
          break;
        }
        if (pos > errStart && isWs(source.charCodeAt(pos - 1))) {
          const nextWord = peekWordAt(pos);
          if (nextWord && TOP_LEVEL_KEYWORDS.has(nextWord)) {
            break;
          }
        }
        pos++;
      }
      let trimmedEnd = pos;
      while (trimmedEnd > errStart && isWs(source.charCodeAt(trimmedEnd - 1))) {
        trimmedEnd--;
      }
      if (trimmedEnd === errStart) {
        pos++;
        trimmedEnd = pos;
      }
      const raw = source.slice(errStart, trimmedEnd);
      pushError(`Unexpected top-level token '${raw}'.`, errStart, trimmedEnd);
      declarations.push({
        kind: 'error',
        range: rangeOf(errStart, trimmedEnd),
        raw
      });
    }
    skipTrivia();
  }

  return {
    comments,
    declarations,
    errors,
    lineEnding,
    source,
    sourceName
  };
};

const toLoc = (pos: SourcePosition, source: string): EDLLocation => ({
  column: pos.column,
  line: pos.line,
  source
});

const evalValue = (value: TolerantValue, source: string): unknown => {
  switch (value.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'null':
      return value.value;
    case 'reference':
      return new EDLReference(value.path, toLoc(value.range.start, source));
    case 'array':
      return value.elements.map(el => evalValue(el.value, source));
    case 'map': {
      if (value.pairs.length === 0) {
        return {};
      }
      const out: Record<string, unknown> = Object.create(null);
      for (const pair of value.pairs) {
        out[pair.key.value] = pair.value
          ? evalValue(pair.value, source)
          : undefined;
      }
      return out;
    }
    case 'error':
      return undefined;
  }
};

/**
 * Converts a `TolerantDocument` into the core parser's `EDLNode[]` shape,
 * including `meta` and 1-based line / Unicode code point column locations.
 *
 * Used to verify agreement with `parseNodes` across the EDL corpus and by
 * downstream authoring tools.
 */
export const tolerantToEDLNodes = (
  doc: TolerantDocument,
  sourceName = doc.sourceName
): EDLNode[] => {
  const nodes: EDLNode[] = [];
  for (const decl of doc.declarations) {
    if (decl.kind === 'error') {
      continue;
    }
    if (decl.kind === 'include') {
      nodes.push({
        location: toLoc(decl.range.start, sourceName),
        path: decl.path?.value ?? '',
        type: 'include'
      });
      continue;
    }
    if (decl.kind === 'def') {
      const columns: EDLComponentColumn[] = decl.columns.map(c => {
        const col: EDLComponentColumn = {
          name: c.name.value,
          type: c.type?.value ?? ''
        };
        for (const flag of c.flags) {
          if (flag.kind === 'not_null') {
            col.optional = false;
          }
          if (flag.kind === 'is_unique') {
            col.isUnique = true;
          }
        }
        if (c.default) {
          col.default =
            c.default.kind === 'value'
              ? evalValue(c.default.value, sourceName)
              : c.default.parsedValue;
        }
        return col;
      });
      const defNode: EDLComponentDef = {
        columns,
        id: decl.name?.value ?? '',
        location: toLoc((decl.name ?? decl).range.start, sourceName),
        type: 'component'
      };
      nodes.push(defNode as unknown as EDLNode);
      continue;
    }

    const blocks: EDLBlock[] = decl.components.map(comp => ({
      location: toLoc(comp.name.range.start, sourceName),
      name: comp.name.value,
      properties: comp.properties.map(prop => ({
        location: toLoc(prop.name.range.start, sourceName),
        name: prop.name.value,
        value: prop.value ? evalValue(prop.value, sourceName) : undefined
      }))
    }));
    const bases = decl.bases?.bases;
    const meta: EDLMetadata = {
      bases: (bases ?? []).map(b => toLoc(b.range.start, sourceName)),
      blocks,
      location: toLoc((decl.name ?? decl).range.start, sourceName)
    };
    const node: EDLNode = {
      components: Object.fromEntries(
        blocks.map(b => [
          b.name,
          Object.fromEntries(b.properties.map(p => [p.name, p.value]))
        ])
      ),
      id: decl.name?.value,
      meta,
      type: decl.kind,
      ...(bases ? { extends: bases.map(b => b.value) } : {}),
      ...(decl.was?.oldName !== undefined
        ? { was: decl.was.oldName.value }
        : {})
    };
    nodes.push(node);
  }
  return nodes;
};
