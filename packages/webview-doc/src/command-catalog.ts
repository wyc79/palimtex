import type { LatexPackageInfo } from '@palimtex/core';
import type { EditorMode } from './protocol.js';

export type LatexCommandCategory = 'citation' | 'reference' | 'format' | 'structure' | 'utility';
export type LatexCommandInteraction = 'direct' | 'parameterized' | 'structured';
export type LatexCommandParamKind =
  'citation' | 'reference' | 'footnote' | 'label' | 'section' | 'environment';

export interface LatexCommandDef {
  id: string;
  cmdKey: string;
  latexName: string;
  description: string;
  category: LatexCommandCategory;
  interaction: LatexCommandInteraction;
  paramHint?: string;
  paramKind?: LatexCommandParamKind;
  requiresPackage?: 'natbib' | 'biblatex' | 'cleveref' | 'hyperref' | 'amsmath';
  blockOnly?: boolean;
  inlineOnly?: boolean;
}

export interface CommandFilterContext {
  mode: EditorMode;
  packages?: LatexPackageInfo;
  hasSelection: boolean;
  atBlockStart: boolean;
  insideHeadingOrCaption: boolean;
  insideMath?: boolean;
  allowBlockCommands?: boolean;
}

export const LATEX_COMMAND_CATALOG: readonly LatexCommandDef[] = [
  {
    id: 'cite',
    cmdKey: 'cite',
    latexName: '\\cite',
    description: 'Insert citation',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
  },
  {
    id: 'citep',
    cmdKey: 'citep',
    latexName: '\\citep',
    description: 'Parenthetical citation (natbib)',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
    requiresPackage: 'natbib',
  },
  {
    id: 'citet',
    cmdKey: 'citet',
    latexName: '\\citet',
    description: 'Textual citation (natbib)',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
    requiresPackage: 'natbib',
  },
  {
    id: 'citeauthor',
    cmdKey: 'citeauthor',
    latexName: '\\citeauthor',
    description: 'Author-only citation (natbib)',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
    requiresPackage: 'natbib',
  },
  {
    id: 'parencite',
    cmdKey: 'parencite',
    latexName: '\\parencite',
    description: 'Parenthetical citation (biblatex)',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
    requiresPackage: 'biblatex',
  },
  {
    id: 'textcite',
    cmdKey: 'textcite',
    latexName: '\\textcite',
    description: 'Textual citation (biblatex)',
    category: 'citation',
    interaction: 'parameterized',
    paramHint: 'Pick entries',
    paramKind: 'citation',
    requiresPackage: 'biblatex',
  },
  {
    id: 'ref',
    cmdKey: 'ref',
    latexName: '\\ref',
    description: 'Cross-reference label',
    category: 'reference',
    interaction: 'parameterized',
    paramHint: 'Pick label',
    paramKind: 'reference',
  },
  {
    id: 'eqref',
    cmdKey: 'eqref',
    latexName: '\\eqref',
    description: 'Equation reference',
    category: 'reference',
    interaction: 'parameterized',
    paramHint: 'Pick equation',
    paramKind: 'reference',
    requiresPackage: 'amsmath',
  },
  {
    id: 'cref',
    cmdKey: 'cref',
    latexName: '\\cref',
    description: 'Smart cross-reference (cleveref)',
    category: 'reference',
    interaction: 'parameterized',
    paramHint: 'Pick label',
    paramKind: 'reference',
    requiresPackage: 'cleveref',
  },
  {
    id: 'autoref',
    cmdKey: 'autoref',
    latexName: '\\autoref',
    description: 'Named cross-reference (hyperref)',
    category: 'reference',
    interaction: 'parameterized',
    paramHint: 'Pick label',
    paramKind: 'reference',
    requiresPackage: 'hyperref',
  },
  {
    id: 'textbf',
    cmdKey: 'textbf',
    latexName: '\\textbf',
    description: 'Bold text',
    category: 'format',
    interaction: 'direct',
    inlineOnly: true,
  },
  {
    id: 'textit',
    cmdKey: 'textit',
    latexName: '\\textit',
    description: 'Italic text',
    category: 'format',
    interaction: 'direct',
    inlineOnly: true,
  },
  {
    id: 'emph',
    cmdKey: 'emph',
    latexName: '\\emph',
    description: 'Emphasized text',
    category: 'format',
    interaction: 'direct',
    inlineOnly: true,
  },
  {
    id: 'underline',
    cmdKey: 'underline',
    latexName: '\\underline',
    description: 'Underlined text',
    category: 'format',
    interaction: 'direct',
    inlineOnly: true,
  },
  {
    id: 'footnote',
    cmdKey: 'footnote',
    latexName: '\\footnote',
    description: 'Insert footnote',
    category: 'structure',
    interaction: 'parameterized',
    paramHint: 'Enter text',
    paramKind: 'footnote',
    inlineOnly: true,
  },
  {
    id: 'label',
    cmdKey: 'label',
    latexName: '\\label',
    description: 'Insert anchor label',
    category: 'reference',
    interaction: 'parameterized',
    paramHint: 'Enter key',
    paramKind: 'label',
  },
  {
    id: 'section',
    cmdKey: 'section',
    latexName: '\\section',
    description: 'Insert section heading',
    category: 'structure',
    interaction: 'parameterized',
    paramHint: 'Heading title',
    paramKind: 'section',
    blockOnly: true,
  },
  {
    id: 'subsection',
    cmdKey: 'subsection',
    latexName: '\\subsection',
    description: 'Insert subsection heading',
    category: 'structure',
    interaction: 'parameterized',
    paramHint: 'Heading title',
    paramKind: 'section',
    blockOnly: true,
  },
  {
    id: 'begin',
    cmdKey: 'begin',
    latexName: '\\begin',
    description: 'Insert environment (equation, list, figure)',
    category: 'structure',
    interaction: 'structured',
    paramHint: 'Pick environment',
    paramKind: 'environment',
    blockOnly: true,
  },
  {
    id: 'backslash',
    cmdKey: '\\',
    latexName: '\\\\',
    description: 'Insert literal backslash character',
    category: 'utility',
    interaction: 'direct',
  },
];

function isPackageAvailable(cmd: LatexCommandDef, packages?: LatexPackageInfo): boolean {
  if (!cmd.requiresPackage) return true;
  if (cmd.requiresPackage === 'natbib') {
    return packages?.citationPackage === 'natbib';
  }
  if (cmd.requiresPackage === 'biblatex') {
    return packages?.citationPackage === 'biblatex';
  }
  if (cmd.requiresPackage === 'amsmath') {
    if (!packages || packages.packages.length === 0) return true;
    return packages.packages.includes('amsmath') || packages.packages.includes('mathtools');
  }
  return Boolean(packages?.packages.includes(cmd.requiresPackage));
}

/**
 * Filter and rank native LaTeX command candidates based on query string,
 * editor mode, detected manuscript packages, and caret/block context.
 */
export function filterLatexCommands(
  rawQuery: string,
  ctx: CommandFilterContext,
): LatexCommandDef[] {
  if (ctx.mode === 'reviewing') {
    return [];
  }

  const q = rawQuery.trim().replace(/^\\/, '').toLowerCase();
  const scored: Array<{ cmd: LatexCommandDef; score: number }> = [];

  for (const cmd of LATEX_COMMAND_CATALOG) {
    if (!isPackageAvailable(cmd, ctx.packages)) continue;

    if (cmd.blockOnly) {
      if (ctx.allowBlockCommands === false || ctx.insideHeadingOrCaption) continue;
      if (!ctx.atBlockStart && q.length === 0) continue;
    }

    if (ctx.insideMath && cmd.category === 'format') continue;

    if (rawQuery.trim() === '\\' && cmd.id === 'backslash') {
      scored.push({ cmd, score: 200 });
      continue;
    }

    if (!q) {
      let base = 10;
      if (cmd.category === 'citation') base += 20;
      if (cmd.category === 'reference') base += 15;
      if (ctx.hasSelection && cmd.category === 'format') base += 25;
      if (ctx.atBlockStart && cmd.blockOnly) base += 12;
      if (cmd.id === 'backslash') base = 1;
      scored.push({ cmd, score: base });
      continue;
    }

    const keyLower = cmd.cmdKey.toLowerCase();
    const descLower = cmd.description.toLowerCase();
    let score = -1;
    if (keyLower === q) score = 120;
    else if (keyLower.startsWith(q)) score = 90 - keyLower.length;
    else if (keyLower.includes(q)) score = 60;
    else if (descLower.includes(q)) score = 30;
    else if (cmd.id === 'backslash' && ('backslash'.includes(q) || q === '\\')) score = 20;

    if (score >= 0) {
      if (ctx.hasSelection && cmd.category === 'format') score += 8;
      scored.push({ cmd, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.cmd.cmdKey.localeCompare(b.cmd.cmdKey));
  return scored.map((s) => s.cmd);
}
