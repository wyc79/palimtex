import type { PdfBuildFailure, PdfMode } from './protocol.js';

/** One LaTeX error, with the file and line TeX named when it did. */
export interface LatexErrorLocation {
  message: string;
  file?: string;
  line?: number;
}

const MODE_LABEL: Record<PdfMode, string> = {
  canonical: 'Original',
  proposed: 'Proposed',
  redline: 'Redline',
};

const ENGINE_LABEL: Record<string, string> = {
  pdflatex: 'pdfLaTeX',
  xelatex: 'XeLaTeX',
  lualatex: 'LuaLaTeX',
};

const engineLabel = (engine: string) => ENGINE_LABEL[engine] ?? engine;

/** `file:line: message` (TeX with -file-line-error); the file may be absolute or a Windows path. */
const FILE_LINE_ERROR = /^((?:[A-Za-z]:)?[^\s:][^:]*):(\d+): (.*)$/;

/**
 * One entry of a render's `latexErrors` (core's `firstLatexErrors`): the error line, then TeX's
 * `l.<n> …` line when it gave one. `./file.tex:12: message` gives file and line; `! message`
 * gives the line from `l.<n>`.
 */
export function parseLatexError(entry: string): LatexErrorLocation {
  const [first = '', ...rest] = entry.split(/\r?\n/);
  const at = rest.map((line) => /^l\.(\d+)/.exec(line)).find(Boolean);
  const located = FILE_LINE_ERROR.exec(first.trim());
  if (located) {
    return {
      file: located[1]!.replace(/^\.\//, ''),
      line: Number(located[2]),
      message: located[3]!.trim(),
    };
  }
  const message = first.replace(/^!\s*/, '').trim();
  return at ? { line: Number(at[1]), message } : { message };
}

/** The first of a render's LaTeX errors, when it had any. */
export function firstLatexError(
  entries: readonly string[] | undefined,
): LatexErrorLocation | undefined {
  const first = entries?.find((entry) => entry.trim());
  return first ? parseLatexError(first) : undefined;
}

/** A build's time as the reader's local `HH:MM`. */
export function localTimeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** What the failed-build banner shows: its title, its lines, the stale PDF's label, its buttons. */
export interface BuildFailureBanner {
  title: string;
  lines: string[];
  /** The PDF still on screen is not the build that failed: `Showing Original from 22:30 — …`. */
  stale?: string;
  actions: Array<'retryXelatex' | 'openLog'>;
}

/**
 * The failed-build banner (KF D17): which build failed, the engine and how it was chosen, the first
 * LaTeX error with its file and line (or why the build stopped before TeX ran), and the PDF still
 * on screen with its local time. Open log is always offered (the PalimTeX output when the build
 * kept no log); Retry with XeLaTeX when the build ran pdfLaTeX.
 */
export function describeBuildFailure(failure: PdfBuildFailure): BuildFailureBanner {
  const failed = `${MODE_LABEL[failure.mode]} build failed`;
  const lines: string[] = [];
  if (failure.engine) {
    const how = [failure.engineSource, failure.engineReason].filter(Boolean).join(': ');
    const retried = failure.engineRetry
      ? ` — Retried with ${engineLabel(failure.engineRetry.to)} (${engineLabel(failure.engineRetry.from)} failed${
          failure.engineRetry.reason ? `: ${failure.engineRetry.reason}` : ''
        })`
      : '';
    lines.push(`Engine: ${engineLabel(failure.engine)}${how ? ` (${how})` : ''}${retried}`);
  }
  if (failure.stoppedBeforeTex) {
    lines.push(`Stopped before TeX ran: ${failure.stoppedBeforeTex}`);
  }
  if (failure.error) {
    const { file, line, message } = failure.error;
    const where = file ? `${file}${line ? `:${line}` : ''}: ` : line ? `Line ${line}: ` : '';
    lines.push(`${where}${message}`);
  }
  const shown = failure.shown;
  const time = shown?.publishedAt ? localTimeLabel(shown.publishedAt) : '';
  return {
    title: failed,
    lines,
    ...(shown
      ? { stale: `Showing ${MODE_LABEL[shown.mode]}${time ? ` from ${time}` : ''} — ${failed}` }
      : {}),
    actions: [...(failure.canRetryXelatex ? ['retryXelatex' as const] : []), 'openLog' as const],
  };
}
