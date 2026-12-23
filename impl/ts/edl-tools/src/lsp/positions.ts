import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { EDLLocation } from '@odgn/ecs/edl';

import type { SourceRange } from '../tolerant-parser';
import type { LspPosition, LspRange } from './protocol';

/** Converts a filesystem path into a canonical `file://` URI. */
export const filePathToUri = (filePath: string): string =>
  pathToFileURL(resolve(filePath)).href;

/** Converts a `file://` URI into a resolved filesystem path, or `undefined`. */
export const uriToFilePath = (uri: string): string | undefined => {
  if (!uri.startsWith('file://')) {
    return undefined;
  }
  try {
    return resolve(fileURLToPath(uri));
  } catch {
    return undefined;
  }
};

/** Splits text into lines without newline terminators, retaining line-start UTF-16 offsets. */
export const computeLineStarts = (text: string): number[] => {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      starts.push(i + 1);
    }
  }
  return starts;
};

/** Converts a 0-based UTF-16 offset to a 0-based LSP `{ line, character }`. */
export const offsetToLspPosition = (
  text: string,
  offset: number,
  lineStarts: readonly number[] = computeLineStarts(text)
): LspPosition => {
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
  return { character: clamped - lineStarts[lo]!, line: lo };
};

/** Converts a 0-based LSP `{ line, character }` to a 0-based UTF-16 offset. */
export const lspPositionToOffset = (
  text: string,
  pos: LspPosition,
  lineStarts: readonly number[] = computeLineStarts(text)
): number => {
  if (pos.line <= 0) {
    return Math.max(
      0,
      Math.min(pos.character, lineLength(text, 0, lineStarts))
    );
  }
  if (pos.line >= lineStarts.length) {
    return text.length;
  }
  const start = lineStarts[pos.line]!;
  const maxCol = lineLength(text, pos.line, lineStarts);
  return start + Math.max(0, Math.min(pos.character, maxCol));
};

const lineLength = (
  text: string,
  lineIndex: number,
  lineStarts: readonly number[]
): number => {
  const start = lineStarts[lineIndex]!;
  const rawEnd =
    lineIndex + 1 < lineStarts.length
      ? lineStarts[lineIndex + 1]! - 1
      : text.length;
  const end =
    rawEnd > start && text.charCodeAt(rawEnd - 1) === 0x0d
      ? rawEnd - 1
      : rawEnd;
  return Math.max(0, end - start);
};

/** Converts a tolerant-parser `SourceRange` to an LSP `LspRange`. */
export const sourceRangeToLspRange = (
  text: string,
  range: SourceRange,
  lineStarts: readonly number[] = computeLineStarts(text)
): LspRange => ({
  end: offsetToLspPosition(text, range.end.offset, lineStarts),
  start: offsetToLspPosition(text, range.start.offset, lineStarts)
});

/**
 * Converts a 1-based line and 1-based Unicode code point column (as used by
 * `EDLLocation` and `CheckDiagnostic`) into a 0-based UTF-16 `LspPosition`.
 */
export const codePointToLspPosition = (
  text: string,
  line1: number,
  column1: number,
  lineStarts: readonly number[] = computeLineStarts(text)
): LspPosition => {
  const lineIdx = Math.max(0, Math.min(line1 - 1, lineStarts.length - 1));
  const start = lineStarts[lineIdx]!;
  const len = lineLength(text, lineIdx, lineStarts);
  const lineText = text.slice(start, start + len);
  const targetCp = Math.max(0, column1 - 1);
  let utf16 = 0;
  let cp = 0;
  for (const ch of lineText) {
    if (cp >= targetCp) {
      break;
    }
    utf16 += ch.length;
    cp++;
  }
  return { character: utf16, line: lineIdx };
};

/** Converts an `EDLLocation` into an `LspRange` spanning the identifier/token at that location. */
export const edlLocationToLspRange = (
  text: string | undefined,
  location: Pick<EDLLocation, 'column' | 'line'>
): LspRange => {
  if (text === undefined) {
    const start: LspPosition = {
      character: Math.max(0, location.column - 1),
      line: Math.max(0, location.line - 1)
    };
    return {
      end: { character: start.character + 1, line: start.line },
      start
    };
  }
  const lineStarts = computeLineStarts(text);
  const start = codePointToLspPosition(
    text,
    location.line,
    location.column,
    lineStarts
  );
  const startOffset = lspPositionToOffset(text, start, lineStarts);
  let endOffset = startOffset;
  while (endOffset < text.length && /[\w$-]/.test(text[endOffset]!)) {
    endOffset++;
  }
  if (endOffset === startOffset && startOffset < text.length) {
    endOffset = startOffset + 1;
  }
  return {
    end: offsetToLspPosition(text, endOffset, lineStarts),
    start
  };
};

/** Full-document LSP range from (0, 0) to the end of `text`. */
export const fullDocumentRange = (text: string): LspRange => {
  const lineStarts = computeLineStarts(text);
  return {
    end: offsetToLspPosition(text, text.length, lineStarts),
    start: { character: 0, line: 0 }
  };
};

/** Checks whether `offset` falls within `[range.start.offset, range.end.offset]`. */
export const offsetInRange = (offset: number, range: SourceRange): boolean =>
  offset >= range.start.offset && offset <= range.end.offset;

// eslint-disable-next-line unicorn/text-encoding-identifier-case -- LSP specifies the hyphenated spelling.
export const LSP_UTF8 = 'utf-8';
export type PositionEncoding = typeof LSP_UTF8 | 'utf-16' | 'utf-32';

const width = (ch: string, encoding: PositionEncoding) =>
  encoding === LSP_UTF8
    ? Buffer.byteLength(ch)
    : encoding === 'utf-32'
      ? 1
      : ch.length;

/** The workspace uses JS offsets. Convert only at the protocol boundary. */
export const convertPosition = (
  text: string,
  position: LspPosition,
  from: PositionEncoding,
  to: PositionEncoding,
  starts: readonly number[] = computeLineStarts(text)
): LspPosition => {
  const { character, line } = position;
  const start = starts[line];
  if (from === to || start === undefined) {
    return position;
  }
  const end = start + lineLength(text, line, starts);
  let consumed = 0;
  let converted = 0;
  for (const ch of text.slice(start, end)) {
    consumed += width(ch, from);
    if (consumed > character) {
      break;
    }
    converted += width(ch, to);
  }
  return { character: converted, line };
};
