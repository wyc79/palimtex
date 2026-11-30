export interface PreparedKatex {
  latex: string;
  labels: string[];
}

export type TableAlign = 'left' | 'center' | 'right';

export interface ParsedTableCell {
  text: string;
  colSpan: number;
  rowSpan: number;
  align?: TableAlign;
  contentFrom: number;
  contentTo: number;
  rawFrom: number;
  rawTo: number;
}

export interface CommandArgSpan {
  start: number;
  end: number;
  innerFrom: number;
  innerTo: number;
  arg: string;
}

export interface ParsedLatexTable {
  caption?: string;
  labels: string[];
  colAligns: TableAlign[];
  headerRows: ParsedTableCell[][];
  bodyRows: ParsedTableCell[][];
}

function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function findBalancedEnd(text: string, openIdx: number, openCh: string, closeCh: string): number {
  if (text[openIdx] !== openCh) return -1;
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function stripUnescapedComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') {
          i += 1;
          continue;
        }
        if (line[i] === '%') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function blankUnescapedComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') {
          i += 1;
          continue;
        }
        if (line[i] === '%') {
          return line.slice(0, i) + ' '.repeat(line.length - i);
        }
      }
      return line;
    })
    .join('\n');
}

function scanCommandBalancedArgs(text: string, commandName: string): CommandArgSpan[] {
  const results: CommandArgSpan[] = [];
  const cmdRe = new RegExp(`\\\\${commandName}(?![A-Za-z*])`, 'g');
  let m: RegExpExecArray | null;

  while ((m = cmdRe.exec(text)) !== null) {
    let idx = skipWs(text, m.index + m[0].length);
    if (text[idx] === '[') {
      const closeOpt = findBalancedEnd(text, idx, '[', ']');
      if (closeOpt === -1) continue;
      idx = skipWs(text, closeOpt + 1);
    }
    if (text[idx] !== '{') continue;
    const closeBrace = findBalancedEnd(text, idx, '{', '}');
    if (closeBrace === -1) continue;
    const rawInner = text.slice(idx + 1, closeBrace);
    const leadingWs = rawInner.length - rawInner.replace(/^\s+/, '').length;
    const arg = rawInner.trim();
    const innerFrom = idx + 1 + leadingWs;
    const innerTo = innerFrom + arg.length;
    results.push({
      start: m.index,
      end: closeBrace + 1,
      innerFrom,
      innerTo,
      arg,
    });
    cmdRe.lastIndex = closeBrace + 1;
  }

  return results;
}

/**
 * Extract the first brace-balanced `{...}` argument of `\commandName[...]{arg}`.
 */
export function extractBalancedCommandArg(text: string, commandName: string): string | null {
  const matches = scanCommandBalancedArgs(text, commandName);
  return matches[0]?.arg ?? null;
}

/**
 * Extract the first brace-balanced `{...}` argument span (with exact offsets into `text`)
 * while ignoring commented-out lines via comment blanking.
 */
export function extractBalancedCommandArgSpan(
  text: string,
  commandName: string,
): CommandArgSpan | null {
  const blanked = blankUnescapedComments(text);
  const matches = scanCommandBalancedArgs(blanked, commandName);
  return matches[0] ?? null;
}

/**
 * Map a selection (or collapsed cursor) inside a Figure/Table Card caption textarea
 * back to exact source offsets in `blockRaw` / file source.
 */
export function resolveCaptionCommentRange(
  blockSourceFrom: number,
  blockRaw: string,
  textareaValue: string,
  selStart: number,
  selEnd: number,
): { from: number; to: number; exactText: string } | null {
  const capSpan = extractBalancedCommandArgSpan(blockRaw, 'caption');
  if (!capSpan) return null;

  const rawCap = blockRaw.slice(capSpan.innerFrom, capSpan.innerTo);
  const capAbsFrom = blockSourceFrom + capSpan.innerFrom;
  const capAbsTo = blockSourceFrom + capSpan.innerTo;
  if (capAbsTo <= capAbsFrom) return null;

  let from = capAbsFrom;
  let to = capAbsTo;

  if (selEnd > selStart) {
    const selected = textareaValue.slice(selStart, selEnd);
    if (textareaValue === rawCap) {
      from = capAbsFrom + selStart;
      to = capAbsFrom + selEnd;
    } else if (selected.trim().length > 0) {
      const exactIdx = rawCap.indexOf(selected);
      if (exactIdx !== -1 && rawCap.indexOf(selected, exactIdx + 1) === -1) {
        from = capAbsFrom + exactIdx;
        to = from + selected.length;
      } else {
        const trimmedSel = selected.trim();
        const trimmedIdx = rawCap.indexOf(trimmedSel);
        if (trimmedIdx !== -1 && rawCap.indexOf(trimmedSel, trimmedIdx + 1) === -1) {
          from = capAbsFrom + trimmedIdx;
          to = from + trimmedSel.length;
        }
      }
    }
  }

  if (to <= from) return null;
  return {
    from,
    to,
    exactText: blockRaw.slice(from - blockSourceFrom, to - blockSourceFrom),
  };
}

/**
 * Extract all brace-balanced `{...}` arguments of `\commandName{arg}`.
 */
export function extractAllBalancedCommandArgs(text: string, commandName: string): string[] {
  return scanCommandBalancedArgs(text, commandName).map((m) => m.arg);
}

/**
 * Clean a LaTeX math block/inline expression so KaTeX renders equations cleanly
 * without choking on `\label{...}`, `\nonumber`, `%` comments, or `multline`.
 */
export function prepareKatexLatex(rawLatex: string, displayMode: boolean): PreparedKatex {
  let cleaned = stripUnescapedComments(rawLatex).trim();

  if (!displayMode) {
    if (cleaned.startsWith('\\(') && cleaned.endsWith('\\)')) {
      cleaned = cleaned.slice(2, -2).trim();
    } else if (cleaned.startsWith('$') && cleaned.endsWith('$') && cleaned.length >= 2) {
      cleaned = cleaned.slice(1, -1).trim();
    }
  } else {
    if (cleaned.startsWith('\\[') && cleaned.endsWith('\\]')) {
      cleaned = cleaned.slice(2, -2).trim();
    } else if (cleaned.startsWith('$$') && cleaned.endsWith('$$') && cleaned.length >= 4) {
      cleaned = cleaned.slice(2, -2).trim();
    }
  }

  const labelSpans = scanCommandBalancedArgs(cleaned, 'label');
  const labels = labelSpans.map((s) => s.arg).filter(Boolean);
  for (let i = labelSpans.length - 1; i >= 0; i--) {
    const span = labelSpans[i]!;
    cleaned = cleaned.slice(0, span.start) + cleaned.slice(span.end);
  }

  cleaned = cleaned
    .replace(/\\(nonumber|notag)\b/g, '')
    .replace(/\\(begin|end)\s*\{multline\*?\}/g, '\\$1{gathered}')
    .replace(/\\(begin|end)\s*\{eqnarray\*?\}/g, '\\$1{aligned}')
    .trim();

  return { latex: cleaned, labels };
}

/**
 * Extract all `\includegraphics[...]{path}` paths inside a figure block or source chunk.
 */
export function extractIncludeGraphicsPaths(rawLatex: string): string[] {
  const uncommented = stripUnescapedComments(rawLatex);
  const matches = [...uncommented.matchAll(/\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)];
  return matches.map((m) => m[1]!.trim()).filter(Boolean);
}

function parseColSpecAligns(spec: string): TableAlign[] {
  const aligns: TableAlign[] = [];
  let i = 0;
  while (i < spec.length) {
    const ch = spec[i]!;
    if (ch === '@') {
      const next = skipWs(spec, i + 1);
      if (spec[next] === '{') {
        const end = findBalancedEnd(spec, next, '{', '}');
        if (end !== -1) {
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === 'l' || ch === 'X' || ch === 'p' || ch === 'm' || ch === 'b') {
      aligns.push('left');
      if ((ch === 'p' || ch === 'm' || ch === 'b') && spec[skipWs(spec, i + 1)] === '{') {
        const end = findBalancedEnd(spec, skipWs(spec, i + 1), '{', '}');
        if (end !== -1) {
          i = end + 1;
          continue;
        }
      }
    } else if (ch === 'c') {
      aligns.push('center');
    } else if (ch === 'r') {
      aligns.push('right');
    }
    i += 1;
  }
  return aligns;
}

function alignFromChar(spec: string): TableAlign | undefined {
  const aligns = parseColSpecAligns(spec);
  return aligns[0];
}

interface RawSegment {
  text: string;
  from: number;
}

function splitTopLevelRows(body: string, bodyFrom: number): RawSegment[] {
  const rows: RawSegment[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '\\') {
      if (body[i + 1] === '\\' && depth === 0) {
        rows.push({ text: body.slice(start, i), from: bodyFrom + start });
        let next = i + 2;
        const afterWs = skipWs(body, next);
        if (body[afterWs] === '[') {
          const closeBracket = findBalancedEnd(body, afterWs, '[', ']');
          if (closeBracket !== -1) {
            next = closeBracket + 1;
          }
        }
        start = next;
        i = next;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
    i += 1;
  }
  const tail = body.slice(start);
  if (tail.trim().length > 0) {
    rows.push({ text: tail, from: bodyFrom + start });
  }
  return rows;
}

function splitTopLevelCols(row: string, rowFrom: number): RawSegment[] {
  const cols: RawSegment[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
    else if (ch === '&' && depth === 0) {
      cols.push({ text: row.slice(start, i), from: rowFrom + start });
      start = i + 1;
    }
  }
  cols.push({ text: row.slice(start), from: rowFrom + start });
  return cols;
}

function stripRuleCommands(row: string): {
  cleaned: string;
  sawMidrule: boolean;
  sawHline: boolean;
  sawEndhead: boolean;
} {
  let sawMidrule = false;
  let sawHline = false;
  let sawEndhead = false;
  let out = row;

  if (/\\midrule\b/.test(out)) sawMidrule = true;
  if (/\\hline\b/.test(out)) sawHline = true;
  if (/\\endhead\b/.test(out) || /\\endfirsthead\b/.test(out)) sawEndhead = true;

  const blankSameLen = (m: string) => m.replace(/[^\n]/g, ' ');
  out = out.replace(
    /\\(toprule|midrule|bottomrule|hline|endfirsthead|endhead|endfoot|endlastfoot)\b/g,
    blankSameLen,
  );
  // Blank \cline{...} and \cmidrule(...){...} and optional [...] preserving character offsets
  out = out.replace(/\\(?:cline|cmidrule)(?:\([^)]*\))?(?:\[[^\]]*\])?\s*\{[^}]*\}/g, blankSameLen);
  out = out.replace(/\\specialrule\{[^}]*\}\{[^}]*\}\{[^}]*\}/g, blankSameLen);

  return { cleaned: out, sawMidrule, sawHline, sawEndhead };
}

function trimSpan(str: string, baseOffset: number): { text: string; from: number } {
  const trimmedStart = str.replace(/^\s+/, '');
  const adv = str.length - trimmedStart.length;
  return {
    text: trimmedStart.trimEnd(),
    from: baseOffset + adv,
  };
}

function parseTableCell(
  rawCell: string,
  cellFrom: number,
  defaultAlign?: TableAlign,
): ParsedTableCell {
  let { text: work, from: offset } = trimSpan(rawCell, cellFrom);
  let colSpan = 1;
  let rowSpan = 1;
  let align = defaultAlign;

  // Unwrap \multicolumn{n}{colspec}{content} and \multirow{n}{width}{content}
  for (let pass = 0; pass < 2; pass++) {
    if (work.startsWith('\\multicolumn')) {
      let idx = skipWs(work, '\\multicolumn'.length);
      const args: Array<{ content: string; contentStart: number }> = [];
      for (let k = 0; k < 3; k++) {
        if (work[idx] !== '{') break;
        const end = findBalancedEnd(work, idx, '{', '}');
        if (end === -1) break;
        args.push({ content: work.slice(idx + 1, end), contentStart: offset + idx + 1 });
        idx = skipWs(work, end + 1);
      }
      if (args.length === 3) {
        const n = Number.parseInt(args[0]!.content, 10);
        if (Number.isFinite(n) && n > 1) colSpan = n;
        align = alignFromChar(args[1]!.content) ?? align;
        ({ text: work, from: offset } = trimSpan(args[2]!.content, args[2]!.contentStart));
      }
    }
    if (work.startsWith('\\multirow')) {
      let idx = skipWs(work, '\\multirow'.length);
      if (work[idx] === '[') {
        const endOpt = findBalancedEnd(work, idx, '[', ']');
        if (endOpt !== -1) idx = skipWs(work, endOpt + 1);
      }
      const args: Array<{ content: string; contentStart: number }> = [];
      for (let k = 0; k < 3; k++) {
        if (work[idx] !== '{') break;
        const end = findBalancedEnd(work, idx, '{', '}');
        if (end === -1) break;
        args.push({ content: work.slice(idx + 1, end), contentStart: offset + idx + 1 });
        idx = skipWs(work, end + 1);
      }
      if (args.length === 3) {
        const n = Number.parseInt(args[0]!.content, 10);
        if (Number.isFinite(n) && n > 1) rowSpan = n;
        ({ text: work, from: offset } = trimSpan(args[2]!.content, args[2]!.contentStart));
      }
    }
  }

  const contentFrom = offset;
  const contentTo = offset + work.length;
  const rawFrom = cellFrom;
  const rawTo = cellFrom + rawCell.length;
  const displayWork = work
    .replace(/~/g, ' ')
    .replace(/\\newline\b/g, ' ')
    .trim();
  return {
    text: displayWork,
    colSpan,
    rowSpan,
    contentFrom,
    contentTo,
    rawFrom,
    rawTo,
    ...(align ? { align } : {}),
  };
}

/**
 * Parse a LaTeX `table` / `tabular` / `tabularx` / `longtable` block into a structured
 * HTML-renderable grid with optional caption, labels, header rows, and cell spans.
 */
export function parseLatexTable(rawLatex: string): ParsedLatexTable | null {
  const blanked = blankUnescapedComments(rawLatex);
  const beginRe = /\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/;
  const beginMatch = beginRe.exec(blanked);
  if (!beginMatch) return null;

  const envName = beginMatch[1]!;
  const afterBegin = skipWs(blanked, beginMatch.index + beginMatch[0].length);
  const endRe = new RegExp(`\\\\end\\s*\\{${envName.replace('*', '\\*')}\\}`);
  const endMatch = endRe.exec(blanked.slice(afterBegin));
  if (!endMatch) return null;

  let cursor = afterBegin;
  if (blanked[cursor] === '[') {
    const closeOpt = findBalancedEnd(blanked, cursor, '[', ']');
    if (closeOpt !== -1) cursor = skipWs(blanked, closeOpt + 1);
  }

  // `tabular*`, `tabularx`, and `tabulary` take a width `{...}` before the column spec `{...}`
  if (envName === 'tabular*' || envName === 'tabularx' || envName === 'tabulary') {
    if (blanked[cursor] === '{') {
      const closeWidth = findBalancedEnd(blanked, cursor, '{', '}');
      if (closeWidth !== -1) cursor = skipWs(blanked, closeWidth + 1);
    }
  }

  let colAligns: TableAlign[] = [];
  if (blanked[cursor] === '{') {
    const closeSpec = findBalancedEnd(blanked, cursor, '{', '}');
    if (closeSpec !== -1) {
      colAligns = parseColSpecAligns(blanked.slice(cursor + 1, closeSpec));
      cursor = closeSpec + 1;
    }
  }

  const endIdx = afterBegin + endMatch.index;
  const tabularBody = blanked.slice(cursor, endIdx);
  const rawRows = splitTopLevelRows(tabularBody, cursor);

  const collectedRows: ParsedTableCell[][] = [];
  let headerSplitIdx = -1;
  let hlineCount = 0;

  for (const rawRow of rawRows) {
    const { cleaned, sawMidrule, sawHline, sawEndhead } = stripRuleCommands(rawRow.text);
    if (sawHline) hlineCount += 1;
    if ((sawMidrule || sawEndhead) && collectedRows.length > 0 && headerSplitIdx === -1) {
      headerSplitIdx = collectedRows.length;
    } else if (sawHline && hlineCount === 2 && collectedRows.length > 0 && headerSplitIdx === -1) {
      headerSplitIdx = collectedRows.length;
    }

    if (!cleaned.trim()) continue;
    const rawCols = splitTopLevelCols(cleaned, rawRow.from);
    const cells = rawCols.map((c, idx) => parseTableCell(c.text, c.from, colAligns[idx]));
    collectedRows.push(cells);
  }

  if (collectedRows.length === 0) return null;

  const splitAt = headerSplitIdx > 0 ? headerSplitIdx : collectedRows.length > 1 ? 1 : 0;
  const headerRows = splitAt > 0 ? collectedRows.slice(0, splitAt) : [];
  const bodyRows = splitAt > 0 ? collectedRows.slice(splitAt) : collectedRows;

  const caption = extractBalancedCommandArg(blanked, 'caption') ?? undefined;
  const labels = extractAllBalancedCommandArgs(blanked, 'label');

  return {
    ...(caption ? { caption } : {}),
    labels,
    colAligns,
    headerRows,
    bodyRows,
  };
}

const PREVIEW_KEEP_COMMANDS = new Set([
  'textbf',
  'textit',
  'emph',
  'underline',
  'texttt',
  'cite',
  'citep',
  'citet',
  'citeauthor',
  'ref',
  'eqref',
  'cref',
  'Cref',
  'autoref',
  'pageref',
  'label',
  'begin',
  'end',
]);

const PREVIEW_UNWRAP_SINGLE = new Set([
  'makecell',
  'thead',
  'shortstack',
  'mbox',
  'text',
  'textrm',
  'textsf',
  'textsc',
  'textnormal',
]);

const PREVIEW_SIZED_UNWRAP_BRACE_COUNT: Record<string, number> = {
  parbox: 2,
  raisebox: 2,
  scalebox: 2,
  resizebox: 3,
};

const PREVIEW_SYMBOL_MAP: Record<string, string> = {
  checkmark: '✓',
  cmark: '✓',
  xmark: '✗',
  times: '×',
  pm: '±',
  ldots: '…',
  dots: '…',
  textendash: '–',
  textemdash: '—',
  textbackslash: '\\',
};

const PREVIEW_DROP_NO_ARG = new Set([
  'bfseries',
  'itshape',
  'centering',
  'raggedright',
  'raggedleft',
  'arraybackslash',
  'small',
  'footnotesize',
  'scriptsize',
  'tiny',
  'normalsize',
  'large',
  'Large',
  'strut',
]);

const PREVIEW_DROP_ONE_ARG = new Set(['rowcolor', 'cellcolor', 'color', 'hspace', 'vspace']);

const PREVIEW_SWATCH_COMMANDS = new Set(['swatch', 'colorswatch', 'colorbullet', 'legendbox']);

function cleanSiUnit(unit: string): string {
  return unit
    .replace(/\\percent\b/g, '%')
    .replace(/\\[A-Za-z]+\*?/g, '')
    .replace(/[{}]/g, '')
    .trim();
}

function skipHSpaces(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
    i += 1;
  }
  return i;
}

function skipOptionalBracketArgs(text: string, pos: number): number {
  let cursor = skipWs(text, pos);
  while (cursor < text.length && text[cursor] === '[') {
    const closeOpt = findBalancedEnd(text, cursor, '[', ']');
    if (closeOpt === -1) break;
    cursor = skipWs(text, closeOpt + 1);
  }
  return cursor;
}

function findUnescapedClosingDelim(text: string, startPos: number, delim: string): number {
  let i = startPos;
  while (i < text.length) {
    if (text[i] === '\\') {
      if (delim.length === 2 && delim.startsWith('\\') && text.startsWith(delim, i)) {
        return i;
      }
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Expand common table-cell layout, unit, and custom presentation macros for clean preview
 * rendering while preserving math, inline escapes, linebreaks (`\\`), and standard inline tokens.
 */
export function expandPreviewMacros(text: string): string {
  let out = '';
  let i = 0;

  while (i < text.length) {
    // 1. Display/inline dollar math untouched
    if (text.startsWith('$$', i)) {
      const close = findUnescapedClosingDelim(text, i + 2, '$$');
      if (close !== -1) {
        out += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
      out += '$';
      i += 1;
      continue;
    }
    if (text[i] === '$') {
      const close = findUnescapedClosingDelim(text, i + 1, '$');
      if (close !== -1) {
        out += text.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      out += '$';
      i += 1;
      continue;
    }

    if (text[i] !== '\\') {
      out += text[i]!;
      i += 1;
      continue;
    }

    // 2. Bracketed math \(...\) and \[...\] untouched
    if (text.startsWith('\\(', i)) {
      const close = findUnescapedClosingDelim(text, i + 2, '\\)');
      if (close !== -1) {
        out += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    }
    if (text.startsWith('\\[', i)) {
      const close = findUnescapedClosingDelim(text, i + 2, '\\]');
      if (close !== -1) {
        out += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    }

    // 3. Row/cell linebreak \\ with optional [..]
    if (text.startsWith('\\\\', i)) {
      let next = i + 2;
      const afterSpace = skipHSpaces(text, next);
      if (text[afterSpace] === '[') {
        const closeOpt = findBalancedEnd(text, afterSpace, '[', ']');
        if (closeOpt !== -1) next = closeOpt + 1;
      }
      out += text.slice(i, next);
      i = next;
      continue;
    }

    // 4. Control word vs 1-char escape
    const cmdMatch = text.slice(i + 1).match(/^[A-Za-z]+\*?/);
    if (!cmdMatch) {
      const len = i + 1 < text.length ? 2 : 1;
      out += text.slice(i, i + len);
      i += len;
      continue;
    }

    const rawCmd = cmdMatch[0];
    const cmd = rawCmd.replace(/\*$/, '');
    const cmdEnd = i + 1 + rawCmd.length;

    if (PREVIEW_KEEP_COMMANDS.has(cmd)) {
      out += `\\${rawCmd}`;
      i = cmdEnd;
      continue;
    }

    if (PREVIEW_UNWRAP_SINGLE.has(cmd)) {
      const braceIdx = skipOptionalBracketArgs(text, cmdEnd);
      if (text[braceIdx] === '{') {
        const close = findBalancedEnd(text, braceIdx, '{', '}');
        if (close !== -1) {
          out += expandPreviewMacros(text.slice(braceIdx + 1, close));
          i = close + 1;
          continue;
        }
      }
      out += `\\${rawCmd}`;
      i = cmdEnd;
      continue;
    }

    const sizedCount = PREVIEW_SIZED_UNWRAP_BRACE_COUNT[cmd];
    if (sizedCount !== undefined) {
      let cursor = skipOptionalBracketArgs(text, cmdEnd);
      let lastContent: string | null = null;
      let lastEnd = -1;
      for (let k = 0; k < sizedCount; k++) {
        cursor = skipOptionalBracketArgs(text, cursor);
        if (text[cursor] !== '{') break;
        const close = findBalancedEnd(text, cursor, '{', '}');
        if (close === -1) break;
        lastContent = text.slice(cursor + 1, close);
        lastEnd = close + 1;
        cursor = close + 1;
      }
      if (lastContent !== null && lastEnd !== -1) {
        out += expandPreviewMacros(lastContent);
        i = lastEnd;
        continue;
      }
      out += `\\${rawCmd}`;
      i = cmdEnd;
      continue;
    }

    if (cmd === 'num' || cmd === 'si' || cmd === 'SI') {
      const firstBrace = skipOptionalBracketArgs(text, cmdEnd);
      if (text[firstBrace] === '{') {
        const firstClose = findBalancedEnd(text, firstBrace, '{', '}');
        if (firstClose !== -1) {
          const firstVal = text.slice(firstBrace + 1, firstClose);
          if (cmd === 'num') {
            out += firstVal.trim();
            i = firstClose + 1;
            continue;
          }
          if (cmd === 'si') {
            out += cleanSiUnit(firstVal);
            i = firstClose + 1;
            continue;
          }
          // cmd === 'SI'
          const secondBrace = skipOptionalBracketArgs(text, firstClose + 1);
          if (text[secondBrace] === '{') {
            const secondClose = findBalancedEnd(text, secondBrace, '{', '}');
            if (secondClose !== -1) {
              const unit = cleanSiUnit(text.slice(secondBrace + 1, secondClose));
              out += `${firstVal.trim()} ${unit}`;
              i = secondClose + 1;
              continue;
            }
          }
        }
      }
    }

    const symbol = PREVIEW_SYMBOL_MAP[cmd];
    if (symbol !== undefined) {
      out += symbol;
      i = cmdEnd;
      continue;
    }

    if (PREVIEW_DROP_NO_ARG.has(cmd)) {
      i = skipHSpaces(text, cmdEnd);
      continue;
    }

    if (PREVIEW_DROP_ONE_ARG.has(cmd)) {
      const braceIdx = skipOptionalBracketArgs(text, cmdEnd);
      if (text[braceIdx] === '{') {
        const close = findBalancedEnd(text, braceIdx, '{', '}');
        if (close !== -1) {
          i = skipHSpaces(text, close + 1);
          continue;
        }
      }
      i = skipHSpaces(text, cmdEnd);
      continue;
    }

    if (cmd === 'rule') {
      let cursor = skipOptionalBracketArgs(text, cmdEnd);
      let consumed = false;
      for (let k = 0; k < 2; k++) {
        cursor = skipWs(text, cursor);
        if (text[cursor] !== '{') break;
        const close = findBalancedEnd(text, cursor, '{', '}');
        if (close === -1) break;
        cursor = close + 1;
        consumed = k === 1;
      }
      if (consumed) {
        i = skipHSpaces(text, cursor);
        continue;
      }
    }

    if (cmd === 'textcolor') {
      const colorBrace = skipOptionalBracketArgs(text, cmdEnd);
      if (text[colorBrace] === '{') {
        const colorClose = findBalancedEnd(text, colorBrace, '{', '}');
        if (colorClose !== -1) {
          const textBrace = skipWs(text, colorClose + 1);
          if (text[textBrace] === '{') {
            const textClose = findBalancedEnd(text, textBrace, '{', '}');
            if (textClose !== -1) {
              out += expandPreviewMacros(text.slice(textBrace + 1, textClose));
              i = textClose + 1;
              continue;
            }
          }
        }
      }
    }

    // Custom swatch/legend commands -> '▪ '; other custom macros with {...} args -> expanded args joined by space
    let scan = skipOptionalBracketArgs(text, cmdEnd);
    const braceArgs: string[] = [];
    let lastArgEnd = -1;
    while (scan < text.length && text[scan] === '{') {
      const close = findBalancedEnd(text, scan, '{', '}');
      if (close === -1) break;
      braceArgs.push(text.slice(scan + 1, close));
      lastArgEnd = close + 1;
      scan = skipHSpaces(text, lastArgEnd);
    }
    if (braceArgs.length > 0 && lastArgEnd !== -1) {
      if (PREVIEW_SWATCH_COMMANDS.has(cmd)) {
        out += '▪ ';
        let after = skipHSpaces(text, lastArgEnd);
        if (text[after] === '\r') after += 1;
        if (text[after] === '\n') after = skipHSpaces(text, after + 1);
        i = after;
        continue;
      }
      const expandedParts = braceArgs
        .map((arg) => expandPreviewMacros(arg).trim())
        .filter((part) => part.length > 0);
      out += expandedParts.join(' ');
      i = lastArgEnd;
      continue;
    }

    // Unknown 0-arg macro: leave verbatim
    out += `\\${rawCmd}`;
    i = cmdEnd;
  }

  return out;
}
