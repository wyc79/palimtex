/**
 * New paper (KF D59): a folder with a LaTeX document ready to write in, set up for review, so it
 * opens without a question. It never writes into a folder that was there.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';
import { initProject, type HistoryMode } from '@palimtex/core';
import { paperFolderName } from '../shared/new-paper.js';

/** Chinese, Japanese and Korean letters: pdfLaTeX has no fonts for them by itself. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Math as people write it: `$k$`, not the dollars of "between $5 and $6". */
const MATH = /(?<!\\)\$(?!\s)(?:\\.|[^$\\])*(?<![\s\\])\$(?!\d)/g;

function bracesPair(text: string): boolean {
  let depth = 0;
  for (const [token] of text.matchAll(/\\.|[{}]/gs)) {
    if (token === '{') depth++;
    else if (token === '}' && --depth < 0) return false;
  }
  return depth === 0;
}

/** Text with the characters LaTeX gives a meaning to escaped; its commands stay commands. */
function escapeText(text: string, escapeBraces: boolean): string {
  return text.replace(/\\(?:[A-Za-z]+|[^A-Za-z\s])|[\\&%#_$^~{}]/g, (token) => {
    if (token.length > 1) return token;
    if (token === '\\') return '\\textbackslash{}';
    if (token === '^') return '\\textasciicircum{}';
    if (token === '~') return '\\textasciitilde{}';
    if (token === '{' || token === '}') return escapeBraces ? `\\${token}` : token;
    return `\\${token}`;
  });
}

/** A title as it was typed, as LaTeX: `Costs & Gains` is `Costs \& Gains`, `$k$-means` stays. */
export function titleSource(title: string): string {
  const text = title.replace(/\s+/g, ' ').trim();
  const escapeBraces = !bracesPair(text);
  let out = '';
  let from = 0;
  for (const math of text.matchAll(MATH)) {
    out += escapeText(text.slice(from, math.index), escapeBraces) + math[0];
    from = math.index + math[0].length;
  }
  return out + escapeText(text.slice(from), escapeBraces);
}

/**
 * The document a new paper starts as: what every article needs, with a sentence to write over in
 * each part (Document View has no place to type in an empty one).
 */
function paperSource(title: string): string {
  const cjk = CJK.test(title);
  return [
    ...(cjk ? ['% !TEX program = xelatex'] : []),
    '\\documentclass[11pt]{article}',
    '',
    ...(cjk ? ['\\usepackage[scheme=plain]{ctex}'] : []),
    '\\usepackage{amsmath}',
    '\\usepackage{graphicx}',
    '\\usepackage{hyperref}',
    '',
    `\\title{${titleSource(title)}}`,
    '\\author{}',
    '\\date{\\today}',
    '',
    '\\begin{document}',
    '',
    '\\maketitle',
    '',
    '\\begin{abstract}',
    'Write the abstract here.',
    '\\end{abstract}',
    '',
    '\\section{Introduction}',
    '',
    'Write the introduction here.',
    '',
    '\\bibliographystyle{plain}',
    '\\bibliography{references}',
    '',
    '\\end{document}',
    '',
  ].join('\n');
}

/** One of the person's settings, as the app's settings file has it. */
export function savedSetting(settingsFile: string, key: string): unknown {
  try {
    const settings = parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown> | null;
    return settings?.[key];
  } catch {
    return undefined; // no settings of their own yet
  }
}

/** How a paper's history is kept (`palimtex.historyMode` in the app's settings file). */
export function historyModeSetting(settingsFile: string): HistoryMode {
  return savedSetting(settingsFile, 'palimtex.historyMode') === 'single' ? 'single' : 'per-user';
}

function folderProblem(error: unknown, parent: string, name: string): Error {
  const place = path.basename(parent) || parent;
  switch ((error as NodeJS.ErrnoException).code) {
    case 'EEXIST':
      return new Error(
        `There is already a folder named “${name}” in “${place}”. Change the title or the folder.`,
      );
    case 'ENOENT':
    case 'ENOTDIR':
      return new Error(`The folder “${place}” is not there any more. Choose another one.`);
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return new Error(`PalimTeX may not make a folder in “${place}”. Choose another one.`);
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}

/** Make the paper's folder in `parent` and answer its path; an error's message is for people. */
export function createPaper(paper: {
  parent: string;
  title: string;
  historyMode?: HistoryMode;
}): string {
  const name = paperFolderName(paper.title);
  if (!name) throw new Error('Give the paper a title.');
  const folder = path.join(paper.parent, name);
  try {
    fs.mkdirSync(folder); // fails when the name is taken
  } catch (error) {
    throw folderProblem(error, paper.parent, name);
  }
  try {
    fs.writeFileSync(path.join(folder, 'main.tex'), paperSource(paper.title), 'utf8');
    fs.writeFileSync(path.join(folder, 'references.bib'), '', 'utf8');
    initProject(folder, { rootTex: 'main.tex', historyMode: paper.historyMode ?? 'per-user' });
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true }); // made just above, nothing else in it
    throw error;
  }
  return folder;
}
