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

function scanCommandBalancedArgs(
  text: string,
  commandName: string,
): Array<{ start: number; end: number; arg: string }> {
  const results: Array<{ start: number; end: number; arg: string }> = [];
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
    results.push({
      start: m.index,
      end: closeBrace + 1,
      arg: text.slice(idx + 1, closeBrace).trim(),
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

function splitTopLevelRows(body: string): string[] {
  const rows: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '\\') {
      if (body[i + 1] === '\\' && depth === 0) {
        rows.push(body.slice(start, i));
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
    rows.push(tail);
  }
  return rows;
}

function splitTopLevelCols(row: string): string[] {
  const cols: string[] = [];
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
      cols.push(row.slice(start, i));
      start = i + 1;
    }
  }
  cols.push(row.slice(start));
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

  out = out.replace(
    /\\(toprule|midrule|bottomrule|hline|endfirsthead|endhead|endfoot|endlastfoot)\b/g,
    '',
  );
  // Strip \cline{...} and \cmidrule(...){...} and optional [...]
  out = out.replace(/\\(?:cline|cmidrule)(?:\([^)]*\))?(?:\[[^\]]*\])?\s*\{[^}]*\}/g, '');
  out = out.replace(/\\specialrule\{[^}]*\}\{[^}]*\}\{[^}]*\}/g, '');

  return { cleaned: out.trim(), sawMidrule, sawHline, sawEndhead };
}

function parseTableCell(rawCell: string, defaultAlign?: TableAlign): ParsedTableCell {
  let work = rawCell.trim();
  let colSpan = 1;
  let rowSpan = 1;
  let align = defaultAlign;

  // Unwrap \multicolumn{n}{colspec}{content} and \multirow{n}{width}{content}
  for (let pass = 0; pass < 2; pass++) {
    if (work.startsWith('\\multicolumn')) {
      let idx = skipWs(work, '\\multicolumn'.length);
      const args: string[] = [];
      for (let k = 0; k < 3; k++) {
        if (work[idx] !== '{') break;
        const end = findBalancedEnd(work, idx, '{', '}');
        if (end === -1) break;
        args.push(work.slice(idx + 1, end));
        idx = skipWs(work, end + 1);
      }
      if (args.length === 3) {
        const n = Number.parseInt(args[0]!, 10);
        if (Number.isFinite(n) && n > 1) colSpan = n;
        align = alignFromChar(args[1]!) ?? align;
        work = args[2]!.trim();
      }
    }
    if (work.startsWith('\\multirow')) {
      let idx = skipWs(work, '\\multirow'.length);
      if (work[idx] === '[') {
        const endOpt = findBalancedEnd(work, idx, '[', ']');
        if (endOpt !== -1) idx = skipWs(work, endOpt + 1);
      }
      const args: string[] = [];
      for (let k = 0; k < 3; k++) {
        if (work[idx] !== '{') break;
        const end = findBalancedEnd(work, idx, '{', '}');
        if (end === -1) break;
        args.push(work.slice(idx + 1, end));
        idx = skipWs(work, end + 1);
      }
      if (args.length === 3) {
        const n = Number.parseInt(args[0]!, 10);
        if (Number.isFinite(n) && n > 1) rowSpan = n;
        work = args[2]!.trim();
      }
    }
  }

  work = work
    .replace(/~/g, ' ')
    .replace(/\\newline\b/g, ' ')
    .trim();
  return {
    text: work,
    colSpan,
    rowSpan,
    ...(align ? { align } : {}),
  };
}

/**
 * Parse a LaTeX `table` / `tabular` / `tabularx` / `longtable` block into a structured
 * HTML-renderable grid with optional caption, labels, header rows, and cell spans.
 */
export function parseLatexTable(rawLatex: string): ParsedLatexTable | null {
  const uncommented = stripUnescapedComments(rawLatex);
  const beginRe = /\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/;
  const beginMatch = beginRe.exec(uncommented);
  if (!beginMatch) return null;

  const envName = beginMatch[1]!;
  const afterBegin = skipWs(uncommented, beginMatch.index + beginMatch[0].length);
  const endRe = new RegExp(`\\\\end\\s*\\{${envName.replace('*', '\\*')}\\}`);
  const endMatch = endRe.exec(uncommented.slice(afterBegin));
  if (!endMatch) return null;

  let cursor = afterBegin;
  if (uncommented[cursor] === '[') {
    const closeOpt = findBalancedEnd(uncommented, cursor, '[', ']');
    if (closeOpt !== -1) cursor = skipWs(uncommented, closeOpt + 1);
  }

  // `tabular*`, `tabularx`, and `tabulary` take a width `{...}` before the column spec `{...}`
  if (envName === 'tabular*' || envName === 'tabularx' || envName === 'tabulary') {
    if (uncommented[cursor] === '{') {
      const closeWidth = findBalancedEnd(uncommented, cursor, '{', '}');
      if (closeWidth !== -1) cursor = skipWs(uncommented, closeWidth + 1);
    }
  }

  let colAligns: TableAlign[] = [];
  if (uncommented[cursor] === '{') {
    const closeSpec = findBalancedEnd(uncommented, cursor, '{', '}');
    if (closeSpec !== -1) {
      colAligns = parseColSpecAligns(uncommented.slice(cursor + 1, closeSpec));
      cursor = closeSpec + 1;
    }
  }

  const endIdx = afterBegin + endMatch.index;
  const tabularBody = uncommented.slice(cursor, endIdx);
  const rawRows = splitTopLevelRows(tabularBody);

  const collectedRows: ParsedTableCell[][] = [];
  let headerSplitIdx = -1;
  let hlineCount = 0;

  for (const rawRow of rawRows) {
    const { cleaned, sawMidrule, sawHline, sawEndhead } = stripRuleCommands(rawRow);
    if (sawHline) hlineCount += 1;
    if ((sawMidrule || sawEndhead) && collectedRows.length > 0 && headerSplitIdx === -1) {
      headerSplitIdx = collectedRows.length;
    } else if (sawHline && hlineCount === 2 && collectedRows.length > 0 && headerSplitIdx === -1) {
      headerSplitIdx = collectedRows.length;
    }

    if (!cleaned) continue;
    const rawCols = splitTopLevelCols(cleaned);
    const cells = rawCols.map((c, idx) => parseTableCell(c, colAligns[idx]));
    collectedRows.push(cells);
  }

  if (collectedRows.length === 0) return null;

  const splitAt = headerSplitIdx > 0 ? headerSplitIdx : collectedRows.length > 1 ? 1 : 0;
  const headerRows = splitAt > 0 ? collectedRows.slice(0, splitAt) : [];
  const bodyRows = splitAt > 0 ? collectedRows.slice(splitAt) : collectedRows;

  const caption = extractBalancedCommandArg(uncommented, 'caption') ?? undefined;
  const labels = extractAllBalancedCommandArgs(uncommented, 'label');

  return {
    ...(caption ? { caption } : {}),
    labels,
    colAligns,
    headerRows,
    bodyRows,
  };
}
