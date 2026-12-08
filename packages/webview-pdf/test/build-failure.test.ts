import { describe, expect, it } from 'vitest';
import {
  describeBuildFailure,
  firstLatexError,
  localTimeLabel,
  parseLatexError,
} from '../src/build-failure.js';

describe('a failed build’s first LaTeX error (KF D17)', () => {
  it('reads file and line from -file-line-error output', () => {
    expect(
      parseLatexError('./sections/results.tex:12: Undefined control sequence.\nl.12 \\badmacro'),
    ).toEqual({ file: 'sections/results.tex', line: 12, message: 'Undefined control sequence.' });
  });

  it('reads the line from TeX’s l.<n> line after a "! " error, with no file', () => {
    expect(
      parseLatexError(
        "! LaTeX Error: File `nosuchpackage.sty' not found.\nl.5 \\usepackage{nosuchpackage}",
      ),
    ).toEqual({ line: 5, message: "LaTeX Error: File `nosuchpackage.sty' not found." });
  });

  it('keeps an absolute or Windows path and a message with colons', () => {
    expect(
      parseLatexError('/tmp/job/main.tex:3: Package fontspec Error: needs XeTeX: stop'),
    ).toEqual({
      file: '/tmp/job/main.tex',
      line: 3,
      message: 'Package fontspec Error: needs XeTeX: stop',
    });
    expect(parseLatexError('C:\\work\\main.tex:7: Missing $ inserted.')).toEqual({
      file: 'C:\\work\\main.tex',
      line: 7,
      message: 'Missing $ inserted.',
    });
  });

  it('takes the first entry, and nothing from none', () => {
    expect(firstLatexError(['! Emergency stop.', './a.tex:2: Other.'])).toEqual({
      message: 'Emergency stop.',
    });
    expect(firstLatexError([])).toBeUndefined();
    expect(firstLatexError(undefined)).toBeUndefined();
  });
});

describe('the failed-build banner (KF D17)', () => {
  const at = '2026-12-07T22:30:00.000Z';
  const time = localTimeLabel(at);

  it('names the failed build, the engine and how it was chosen, the error, and the PDF still shown', () => {
    const banner = describeBuildFailure({
      mode: 'proposed',
      engine: 'pdflatex',
      engineSource: 'default',
      engineReason: 'nothing in the document asks for another engine',
      error: { file: 'preamble.tex', line: 4, message: 'Fatal Package fontspec Error' },
      shown: { mode: 'canonical', publishedAt: at },
      canRetryXelatex: true,
      hasLog: true,
    });
    expect(banner.title).toBe('Proposed build failed');
    expect(banner.lines).toEqual([
      'Engine: pdfLaTeX (default: nothing in the document asks for another engine)',
      'preamble.tex:4: Fatal Package fontspec Error',
    ]);
    expect(banner.stale).toBe(`Showing Original from ${time} — Proposed build failed`);
    expect(banner.actions).toEqual(['retryXelatex', 'openLog']);
  });

  it('an Original build failing with an older Original on screen, the line only, no retry for XeLaTeX', () => {
    const banner = describeBuildFailure({
      mode: 'canonical',
      engine: 'xelatex',
      error: { line: 9, message: 'Missing $ inserted.' },
      shown: { mode: 'canonical', publishedAt: at },
      canRetryXelatex: false,
      hasLog: true,
    });
    expect(banner.title).toBe('Original build failed');
    expect(banner.lines).toEqual(['Engine: XeLaTeX', 'Line 9: Missing $ inserted.']);
    expect(banner.stale).toBe(`Showing Original from ${time} — Original build failed`);
    expect(banner.actions).toEqual(['openLog']);
  });

  it('a build stopped before TeX ran, with nothing on screen, says why', () => {
    const banner = describeBuildFailure({
      mode: 'redline',
      stoppedBeforeTex: 'Copying figures/plot.pdf into the build folder stalled',
      canRetryXelatex: false,
      hasLog: false,
    });
    expect(banner.title).toBe('Redline build failed');
    expect(banner.lines).toEqual([
      'Stopped before TeX ran: Copying figures/plot.pdf into the build folder stalled',
    ]);
    expect(banner.stale).toBeUndefined();
    expect(banner.actions).toEqual(['openLog']);
  });

  it('says the build already retried with XeLaTeX', () => {
    const banner = describeBuildFailure({
      mode: 'proposed',
      engine: 'xelatex',
      engineRetry: { from: 'pdflatex', to: 'xelatex', reason: 'fontspec needs XeTeX or LuaTeX' },
      canRetryXelatex: false,
      hasLog: true,
    });
    expect(banner.lines[0]).toBe(
      'Engine: XeLaTeX — Retried with XeLaTeX (pdfLaTeX failed: fontspec needs XeTeX or LuaTeX)',
    );
  });

  it('a stale PDF with no build time still says which one it is', () => {
    expect(
      describeBuildFailure({
        mode: 'proposed',
        shown: { mode: 'canonical' },
        canRetryXelatex: false,
        hasLog: false,
      }).stale,
    ).toBe('Showing Original — Proposed build failed');
  });

  it('local time as HH:MM', () => {
    const date = new Date(at);
    expect(localTimeLabel(at)).toBe(
      `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`,
    );
  });
});
