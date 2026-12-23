import { isDeepStrictEqual } from 'node:util';

import { EDLParseError, parseEDL, type EDLDiagnostic } from '@odgn/ecs/edl';
import { parseNodes } from '@odgn/ecs/internal/edl';

import {
  countCodePoints,
  parseTolerant,
  type ArrayValueNode,
  type BlockDeclaration,
  type ColumnDefNode,
  type CommentNode,
  type ComponentDefDeclaration,
  type ComponentNode,
  type IncludeDeclaration,
  type MapValueNode,
  type NameNode,
  type PropertyNode,
  type SourceRange,
  type TolerantDeclaration,
  type TolerantDocument,
  type TolerantValue
} from './tolerant-parser';

export const FORMAT_MAX_LINE_WIDTH = 100;
const INDENT_UNIT = '  ';
const INDENT_WIDTH = INDENT_UNIT.length;

export type FormatResult =
  | {
      changed: boolean;
      formatted: string;
      ok: true;
    }
  | {
      changed: false;
      error: EDLDiagnostic;
      formatted: string;
      ok: false;
    };

const indentStr = (level: number): string => INDENT_UNIT.repeat(level);

const formatSingleLineValue = (value: TolerantValue): string => {
  switch (value.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'null':
    case 'reference':
    case 'error':
      return value.raw;
    case 'array': {
      if (value.elements.length === 0) {
        return '[]';
      }
      return `[${value.elements.map(el => formatSingleLineValue(el.value)).join(', ')}]`;
    }
    case 'map': {
      if (value.pairs.length === 0) {
        return '{}';
      }
      const pairs = value.pairs.map(
        p => `${p.key.raw}: ${p.value ? formatSingleLineValue(p.value) : ''}`
      );
      return `{ ${pairs.join(' ')} }`;
    }
  }
};

const formatSingleLineProperty = (prop: PropertyNode): string =>
  `${prop.name.raw}: ${prop.value ? formatSingleLineValue(prop.value) : ''}`;

const formatSingleLineComponent = (comp: ComponentNode): string => {
  if (comp.properties.length === 0) {
    return `${comp.name.raw} {}`;
  }
  return `${comp.name.raw} { ${comp.properties.map(formatSingleLineProperty).join(' ')} }`;
};

const formatColumnFlag = (kind: ColumnDefNode['flags'][number]['kind']) =>
  kind === 'not_null' ? 'not null' : kind;

const formatSingleLineColumn = (col: ColumnDefNode): string => {
  const parts: string[] = [`${col.name.raw}: ${col.type?.raw ?? ''}`];
  for (const flag of col.flags) {
    parts.push(formatColumnFlag(flag.kind));
  }
  if (col.default) {
    if (col.default.kind === 'raw') {
      parts.push(`default ${col.default.raw}`);
    } else {
      parts.push(`default ${formatSingleLineValue(col.default.value)}`);
    }
  }
  return parts.join(' ');
};

const formatSingleLineBlockHeader = (decl: BlockDeclaration): string => {
  const parts: string[] = [decl.kind];
  if (decl.name) {
    parts.push(decl.name.raw);
  }
  if (decl.was?.oldName) {
    parts.push('was', decl.was.oldName.raw);
  }
  if (decl.bases && decl.bases.bases.length > 0) {
    parts.push(':', ...decl.bases.bases.map(b => b.raw));
  }
  return parts.join(' ');
};

const formatSingleLineBlock = (decl: BlockDeclaration): string => {
  const header = formatSingleLineBlockHeader(decl);
  if (decl.components.length === 0) {
    return `${header} {}`;
  }
  return `${header} { ${decl.components.map(formatSingleLineComponent).join(' ')} }`;
};

const formatSingleLineDef = (decl: ComponentDefDeclaration): string => {
  const header = `def ${decl.name?.raw ?? ''}`;
  if (decl.columns.length === 0) {
    return `${header} {}`;
  }
  return `${header} { ${decl.columns.map(formatSingleLineColumn).join(' ')} }`;
};

const formatIncludeDeclaration = (decl: IncludeDeclaration): string =>
  `include ${decl.path?.raw ?? ''}`;

type CommentedListOptions<T> = {
  closeOffset: number;
  endLineOf: (item: T) => number;
  endOffsetOf: (item: T) => number;
  formatItem: (item: T, trailingWidth: number) => string;
  indent: number;
  items: readonly T[];
  separatorAfter?: (isLast: boolean) => string;
  startLineOf: (item: T) => number;
  startOffsetOf: (item: T) => number;
};

const formatDocument = (doc: TolerantDocument): string => {
  const { comments, lineEnding: eol = '\n' } = doc;
  const blankLineSep = (prevLine: number, nextLine: number): string =>
    nextLine - prevLine >= 2 ? eol + eol : eol;

  const wrapBlock = (
    header: string,
    body: string,
    closePad: string,
    closeDelim: string
  ): string =>
    body.length > 0
      ? `${header}${eol}${body}${eol}${closePad}${closeDelim}`
      : `${header}${eol}${closePad}${closeDelim}`;

  let commentIdx = 0;

  const hasCommentsInRange = (
    startOffset: number,
    endOffset: number
  ): boolean => {
    for (let i = commentIdx; i < comments.length; i++) {
      const offset = comments[i]!.range.start.offset;
      if (offset >= endOffset) {
        return false;
      }
      if (offset >= startOffset) {
        return true;
      }
    }
    return false;
  };

  const takeCommentsBefore = (limitOffset: number): CommentNode[] => {
    const taken: CommentNode[] = [];
    while (
      commentIdx < comments.length &&
      comments[commentIdx]!.range.start.offset < limitOffset
    ) {
      taken.push(comments[commentIdx++]!);
    }
    return taken;
  };

  const takeInlineCommentOnLine = (
    line: number,
    limitOffset: number
  ): CommentNode | undefined => {
    if (commentIdx >= comments.length) {
      return undefined;
    }
    const next = comments[commentIdx]!;
    if (
      next.range.start.line === line &&
      next.range.start.offset < limitOffset
    ) {
      commentIdx++;
      return next;
    }
    return undefined;
  };

  const peekInlineCommentAfter = (
    minOffset: number,
    line: number,
    limitOffset: number
  ): CommentNode | undefined => {
    for (let i = commentIdx; i < comments.length; i++) {
      const c = comments[i]!;
      if (c.range.start.offset >= limitOffset) {
        return undefined;
      }
      if (c.range.start.offset >= minOffset) {
        return c.range.start.line === line ? c : undefined;
      }
    }
    return undefined;
  };

  const emitGapComments = (
    prevEndLine: number,
    limitOffset: number,
    indent: number,
    defaultSep: string
  ): { hadComments: boolean; text: string } => {
    const gap = takeCommentsBefore(limitOffset);
    if (gap.length === 0) {
      return { hadComments: false, text: defaultSep };
    }
    const pad = indentStr(indent);
    let out = '';
    let prevLine = prevEndLine;
    for (let i = 0; i < gap.length; i++) {
      const c = gap[i]!;
      out +=
        i === 0 && c.range.start.line === prevLine
          ? ` ${c.raw}`
          : `${blankLineSep(prevLine, c.range.start.line)}${pad}${c.raw}`;
      prevLine = c.range.end.line;
    }
    out += `${eol}${pad}`;
    return { hadComments: true, text: out };
  };

  const formatCommentedList = <T>(options: CommentedListOptions<T>): string => {
    const {
      closeOffset,
      endLineOf,
      endOffsetOf,
      formatItem,
      indent,
      items,
      separatorAfter,
      startLineOf,
      startOffsetOf
    } = options;
    const pad = indentStr(indent);
    let out = '';
    let lastEndLine: number | undefined;

    const appendComments = (list: readonly CommentNode[]) => {
      for (const c of list) {
        if (lastEndLine !== undefined) {
          out += blankLineSep(lastEndLine, c.range.start.line);
        }
        out += `${pad}${c.raw}`;
        lastEndLine = c.range.end.line;
      }
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const isLast = i === items.length - 1;
      const nextLimit = isLast ? closeOffset : startOffsetOf(items[i + 1]!);

      appendComments(takeCommentsBefore(startOffsetOf(item)));
      if (lastEndLine !== undefined) {
        out += blankLineSep(lastEndLine, startLineOf(item));
      }

      const sep = separatorAfter ? separatorAfter(isLast) : '';
      const endLine = endLineOf(item);
      const peekedTrailing = peekInlineCommentAfter(
        endOffsetOf(item),
        endLine,
        nextLimit
      );
      const trailingWidth =
        sep.length +
        (peekedTrailing ? 1 + countCodePoints(peekedTrailing.raw) : 0);

      out += `${formatItem(item, trailingWidth)}${sep}`;

      const trailing = takeInlineCommentOnLine(endLine, nextLimit);
      if (trailing) {
        out += ` ${trailing.raw}`;
        lastEndLine = trailing.range.end.line;
      } else {
        lastEndLine = endLine;
      }
    }

    appendComments(takeCommentsBefore(closeOffset));
    return out;
  };

  const formatKeyValue = (
    key: NameNode,
    colonRange: SourceRange | undefined,
    value: TolerantValue | undefined,
    indent: number,
    trailingWidth: number
  ): string => {
    const pad = indentStr(indent);
    let out = `${pad}${key.raw}`;
    let prevLine = key.range.end.line;
    let hadGap = false;

    if (colonRange) {
      const beforeColon = emitGapComments(
        prevLine,
        colonRange.start.offset,
        indent + 1,
        ''
      );
      out += `${beforeColon.text}:`;
      prevLine = colonRange.end.line;
      hadGap = beforeColon.hadComments;
    }

    if (value) {
      const afterColon = emitGapComments(
        prevLine,
        value.range.start.offset,
        indent + 1,
        ' '
      );
      out += afterColon.text;
      const valIndent = afterColon.hadComments || hadGap ? indent + 1 : indent;
      const lastNewline = out.lastIndexOf('\n');
      const currentLinePrefix =
        lastNewline === -1 ? out : out.slice(lastNewline + 1);
      out += formatValue(
        value,
        valIndent,
        countCodePoints(currentLinePrefix),
        trailingWidth
      );
    }

    return out;
  };

  const formatArray = (
    arr: ArrayValueNode,
    indent: number,
    startCol: number,
    trailingWidth: number
  ): string => {
    const openEnd = arr.openBracketRange.end.offset;
    const closeStart =
      arr.closeBracketRange?.start.offset ?? arr.range.end.offset;
    const hasInteriorComments = hasCommentsInRange(openEnd, closeStart);

    if (arr.elements.length === 0 && !hasInteriorComments) {
      return '[]';
    }

    if (arr.range.start.line === arr.range.end.line && !hasInteriorComments) {
      const single = formatSingleLineValue(arr);
      if (
        startCol + countCodePoints(single) + trailingWidth <=
        FORMAT_MAX_LINE_WIDTH
      ) {
        return single;
      }
    }

    let header = '[';
    const openTrailing = takeInlineCommentOnLine(
      arr.openBracketRange.end.line,
      arr.elements[0]?.value.range.start.offset ?? closeStart
    );
    if (openTrailing) {
      header += ` ${openTrailing.raw}`;
    }

    const childIndent = indent + 1;
    const childPad = indentStr(childIndent);
    const body = formatCommentedList({
      closeOffset: closeStart,
      endLineOf: el => el.value.range.end.line,
      endOffsetOf: el => el.value.range.end.offset,
      formatItem: (el, itemTrailingWidth) =>
        `${childPad}${formatValue(
          el.value,
          childIndent,
          childIndent * INDENT_WIDTH,
          itemTrailingWidth
        )}`,
      indent: childIndent,
      items: arr.elements,
      separatorAfter: isLast => (isLast ? '' : ','),
      startLineOf: el => el.value.range.start.line,
      startOffsetOf: el => el.value.range.start.offset
    });

    return wrapBlock(header, body, indentStr(indent), ']');
  };

  const formatMap = (
    map: MapValueNode,
    indent: number,
    startCol: number,
    trailingWidth: number
  ): string => {
    const openEnd = map.openBraceRange.end.offset;
    const closeStart =
      map.closeBraceRange?.start.offset ?? map.range.end.offset;
    const hasInteriorComments = hasCommentsInRange(openEnd, closeStart);

    if (map.pairs.length === 0 && !hasInteriorComments) {
      return '{}';
    }

    if (map.range.start.line === map.range.end.line && !hasInteriorComments) {
      const single = formatSingleLineValue(map);
      if (
        startCol + countCodePoints(single) + trailingWidth <=
        FORMAT_MAX_LINE_WIDTH
      ) {
        return single;
      }
    }

    let header = '{';
    const openTrailing = takeInlineCommentOnLine(
      map.openBraceRange.end.line,
      map.pairs[0]?.key.range.start.offset ?? closeStart
    );
    if (openTrailing) {
      header += ` ${openTrailing.raw}`;
    }

    const childIndent = indent + 1;
    const body = formatCommentedList({
      closeOffset: closeStart,
      endLineOf: p =>
        p.value?.range.end.line ??
        p.colonRange?.end.line ??
        p.key.range.end.line,
      endOffsetOf: p =>
        p.value?.range.end.offset ??
        p.colonRange?.end.offset ??
        p.key.range.end.offset,
      formatItem: (pair, itemTrailingWidth) =>
        formatKeyValue(
          pair.key,
          pair.colonRange,
          pair.value,
          childIndent,
          itemTrailingWidth
        ),
      indent: childIndent,
      items: map.pairs,
      startLineOf: p => p.key.range.start.line,
      startOffsetOf: p => p.key.range.start.offset
    });

    return wrapBlock(header, body, indentStr(indent), '}');
  };

  const formatValue = (
    value: TolerantValue,
    indent: number,
    startCol: number,
    trailingWidth: number
  ): string => {
    switch (value.kind) {
      case 'string':
      case 'number':
      case 'boolean':
      case 'null':
      case 'reference':
      case 'error':
        return value.raw;
      case 'array':
        return formatArray(value, indent, startCol, trailingWidth);
      case 'map':
        return formatMap(value, indent, startCol, trailingWidth);
    }
  };

  const formatComponent = (
    comp: ComponentNode,
    indent: number,
    trailingWidth: number
  ): string => {
    const pad = indentStr(indent);
    const openBrace = comp.openBraceRange;
    const closeBrace = comp.closeBraceRange;
    const openEnd = openBrace?.end.offset ?? comp.range.end.offset;
    const closeStart = closeBrace?.start.offset ?? comp.range.end.offset;
    const hasHeaderComments = openBrace
      ? hasCommentsInRange(comp.name.range.end.offset, openBrace.start.offset)
      : false;
    const hasInteriorComments = hasCommentsInRange(openEnd, closeStart);

    if (
      comp.properties.length === 0 &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      return `${pad}${comp.name.raw} {}`;
    }

    if (
      comp.range.start.line === comp.range.end.line &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      const single = `${pad}${formatSingleLineComponent(comp)}`;
      if (countCodePoints(single) + trailingWidth <= FORMAT_MAX_LINE_WIDTH) {
        return single;
      }
    }

    let header = `${pad}${comp.name.raw}`;
    if (openBrace) {
      const gap = emitGapComments(
        comp.name.range.end.line,
        openBrace.start.offset,
        indent,
        ' '
      );
      header += `${gap.text}{`;
    } else {
      header += ' {';
    }

    if (comp.properties.length === 0 && !hasInteriorComments) {
      return `${header}}`;
    }

    if (openBrace) {
      const openTrailing = takeInlineCommentOnLine(
        openBrace.end.line,
        comp.properties[0]?.range.start.offset ?? closeStart
      );
      if (openTrailing) {
        header += ` ${openTrailing.raw}`;
      }
    }

    const childIndent = indent + 1;
    const body = formatCommentedList({
      closeOffset: closeStart,
      endLineOf: prop => prop.range.end.line,
      endOffsetOf: prop => prop.range.end.offset,
      formatItem: (prop, itemTrailingWidth) =>
        formatKeyValue(
          prop.name,
          prop.colonRange,
          prop.value,
          childIndent,
          itemTrailingWidth
        ),
      indent: childIndent,
      items: comp.properties,
      startLineOf: prop => prop.range.start.line,
      startOffsetOf: prop => prop.range.start.offset
    });

    return wrapBlock(header, body, pad, '}');
  };

  const formatColumn = (
    col: ColumnDefNode,
    indent: number,
    trailingWidth: number
  ): string => {
    const pad = indentStr(indent);
    let out = `${pad}${col.name.raw}`;
    let prevLine = col.name.range.end.line;
    let hadGap = false;

    if (col.colonRange) {
      const beforeColon = emitGapComments(
        prevLine,
        col.colonRange.start.offset,
        indent + 1,
        ''
      );
      out += `${beforeColon.text}:`;
      prevLine = col.colonRange.end.line;
      hadGap = beforeColon.hadComments;
    }

    if (col.type) {
      const afterColon = emitGapComments(
        prevLine,
        col.type.range.start.offset,
        indent + 1,
        ' '
      );
      out += `${afterColon.text}${col.type.raw}`;
      hadGap = hadGap || afterColon.hadComments;
    }

    for (const flag of col.flags) {
      out += ` ${formatColumnFlag(flag.kind)}`;
    }

    if (col.default) {
      if (col.default.kind === 'raw') {
        out += ` default ${col.default.raw}`;
      } else {
        out += ' default ';
        const lastNewline = out.lastIndexOf('\n');
        const currentLinePrefix =
          lastNewline === -1 ? out : out.slice(lastNewline + 1);
        out += formatValue(
          col.default.value,
          hadGap ? indent + 1 : indent,
          countCodePoints(currentLinePrefix),
          trailingWidth
        );
      }
    }

    return out;
  };

  const formatDefDeclaration = (
    decl: ComponentDefDeclaration,
    trailingWidth: number
  ): string => {
    const openBrace = decl.openBraceRange;
    const closeBrace = decl.closeBraceRange;
    const openEnd = openBrace?.end.offset ?? decl.range.end.offset;
    const closeStart = closeBrace?.start.offset ?? decl.range.end.offset;
    const headerEndOffset =
      decl.name?.range.end.offset ?? decl.keywordRange.end.offset;
    const hasHeaderComments = openBrace
      ? hasCommentsInRange(headerEndOffset, openBrace.start.offset)
      : false;
    const hasInteriorComments = hasCommentsInRange(openEnd, closeStart);

    if (
      decl.columns.length === 0 &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      return `def ${decl.name?.raw ?? ''} {}`;
    }

    if (
      decl.columns.length === 1 &&
      decl.range.start.line === decl.range.end.line &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      const single = formatSingleLineDef(decl);
      if (countCodePoints(single) + trailingWidth <= FORMAT_MAX_LINE_WIDTH) {
        return single;
      }
    }

    let header = `def ${decl.name?.raw ?? ''}`;
    const prevLine = decl.name?.range.end.line ?? decl.keywordRange.end.line;
    if (openBrace) {
      const gap = emitGapComments(prevLine, openBrace.start.offset, 0, ' ');
      header += `${gap.text}{`;
    } else {
      header += ' {';
    }

    if (decl.columns.length === 0 && !hasInteriorComments) {
      return `${header}}`;
    }

    if (openBrace) {
      const openTrailing = takeInlineCommentOnLine(
        openBrace.end.line,
        decl.columns[0]?.range.start.offset ?? closeStart
      );
      if (openTrailing) {
        header += ` ${openTrailing.raw}`;
      }
    }

    const body = formatCommentedList({
      closeOffset: closeStart,
      endLineOf: col => col.range.end.line,
      endOffsetOf: col => col.range.end.offset,
      formatItem: (col, itemTrailingWidth) =>
        formatColumn(col, 1, itemTrailingWidth),
      indent: 1,
      items: decl.columns,
      startLineOf: col => col.range.start.line,
      startOffsetOf: col => col.range.start.offset
    });

    return wrapBlock(header, body, '', '}');
  };

  const formatBlockDeclaration = (
    decl: BlockDeclaration,
    trailingWidth: number
  ): string => {
    const openBrace = decl.openBraceRange;
    const closeBrace = decl.closeBraceRange;
    const openEnd = openBrace?.end.offset ?? decl.range.end.offset;
    const closeStart = closeBrace?.start.offset ?? decl.range.end.offset;
    const hasHeaderComments = openBrace
      ? hasCommentsInRange(decl.keywordRange.end.offset, openBrace.start.offset)
      : false;
    const hasInteriorComments = hasCommentsInRange(openEnd, closeStart);

    if (
      decl.components.length === 0 &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      return `${formatSingleLineBlockHeader(decl)} {}`;
    }

    if (
      decl.range.start.line === decl.range.end.line &&
      !hasHeaderComments &&
      !hasInteriorComments
    ) {
      const single = formatSingleLineBlock(decl);
      if (countCodePoints(single) + trailingWidth <= FORMAT_MAX_LINE_WIDTH) {
        return single;
      }
    }

    let header = decl.kind;
    let prevLine = decl.keywordRange.end.line;

    if (decl.name) {
      header += ` ${decl.name.raw}`;
      prevLine = decl.name.range.end.line;
    }
    if (decl.was?.oldName) {
      header += ` was ${decl.was.oldName.raw}`;
      prevLine = decl.was.oldName.range.end.line;
    }
    if (decl.bases) {
      const beforeColon = emitGapComments(
        prevLine,
        decl.bases.colonRange.start.offset,
        1,
        ' '
      );
      header += `${beforeColon.text}:`;
      prevLine = decl.bases.colonRange.end.line;

      for (const base of decl.bases.bases) {
        const beforeBase = emitGapComments(
          prevLine,
          base.range.start.offset,
          1,
          ' '
        );
        header += `${beforeBase.text}${base.raw}`;
        prevLine = base.range.end.line;
      }
    }

    if (openBrace) {
      const beforeBrace = emitGapComments(
        prevLine,
        openBrace.start.offset,
        0,
        ' '
      );
      header += `${beforeBrace.text}{`;
    } else {
      header += ' {';
    }

    if (decl.components.length === 0 && !hasInteriorComments) {
      return `${header}}`;
    }

    if (openBrace) {
      const openTrailing = takeInlineCommentOnLine(
        openBrace.end.line,
        decl.components[0]?.range.start.offset ?? closeStart
      );
      if (openTrailing) {
        header += ` ${openTrailing.raw}`;
      }
    }

    const body = formatCommentedList({
      closeOffset: closeStart,
      endLineOf: comp => comp.range.end.line,
      endOffsetOf: comp => comp.range.end.offset,
      formatItem: (comp, itemTrailingWidth) =>
        formatComponent(comp, 1, itemTrailingWidth),
      indent: 1,
      items: decl.components,
      startLineOf: comp => comp.range.start.line,
      startOffsetOf: comp => comp.range.start.offset
    });

    return wrapBlock(header, body, '', '}');
  };

  const formatDeclaration = (
    decl: TolerantDeclaration,
    trailingWidth: number
  ): string => {
    switch (decl.kind) {
      case 'include':
        return formatIncludeDeclaration(decl);
      case 'def':
        return formatDefDeclaration(decl, trailingWidth);
      case 'atom':
      case 'entity':
      case 'override':
        return formatBlockDeclaration(decl, trailingWidth);
      case 'error':
        return decl.raw;
    }
  };

  const out = formatCommentedList({
    closeOffset: Number.POSITIVE_INFINITY,
    endLineOf: decl => decl.range.end.line,
    endOffsetOf: decl => decl.range.end.offset,
    formatItem: (decl, trailingWidth) => formatDeclaration(decl, trailingWidth),
    indent: 0,
    items: doc.declarations,
    startLineOf: decl => decl.range.start.line,
    startOffsetOf: decl => decl.range.start.offset
  });

  return out.length > 0 ? `${out}${eol}` : '';
};

// Supplying locate keeps ordered block and property occurrences (even duplicates)
// in the core tree. Give every position the same value without touching user data.
const syntaxTree = (text: string) =>
  parseEDL(text, { locate: () => undefined });

const verifyFormat = (
  doc: TolerantDocument,
  tree: ReturnType<typeof syntaxTree>,
  formatted: string
): FormatResult => {
  const { source: text, sourceName: source } = doc;
  const refuse = (message: string): FormatResult => ({
    changed: false,
    error: {
      column: 1,
      kind: 'format_mismatch',
      line: 1,
      message,
      related: [],
      source
    },
    formatted: text,
    ok: false
  });
  if (formatted === text) {
    return { changed: false, formatted, ok: true };
  }
  let candidate;
  try {
    candidate = syntaxTree(formatted);
  } catch {
    return refuse('Formatted output failed to parse.');
  }
  if (!isDeepStrictEqual(tree, candidate)) {
    return refuse('Formatting changed the syntax tree.');
  }
  if (
    doc.comments.length > 0 &&
    !isDeepStrictEqual(
      doc.comments.map(c => c.raw),
      parseTolerant(formatted, source).comments.map(c => c.raw)
    )
  ) {
    return refuse('Formatting changed the comments.');
  }
  return { changed: true, formatted, ok: true };
};

/** Return the original text on syntax errors or unsafe formatter output. */
export const formatWithPrinter = (
  text: string,
  source: string,
  print: (doc: TolerantDocument) => string
): FormatResult => {
  let tree;
  try {
    tree = syntaxTree(text);
  } catch (error) {
    // Use the compiler's code-point coordinates and source excerpt on failure.
    try {
      parseNodes(text, source);
    } catch (error_) {
      if (error_ instanceof EDLParseError) {
        return {
          changed: false,
          error: error_.diagnostics[0]!,
          formatted: text,
          ok: false
        };
      }
      throw error_;
    }
    throw error;
  }
  const doc = parseTolerant(text, source);
  return verifyFormat(doc, tree, print(doc));
};

/** Format one source without resolving includes or composing the project. */
export const formatEDL = (text: string, source = '<input>'): FormatResult =>
  formatWithPrinter(text, source, formatDocument);
