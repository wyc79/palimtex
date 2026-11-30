import { describe, expect, it } from 'vitest';
import { type RenderPdfResult } from '@palimtex/core';
import {
  ShadowBuildManager,
  checkCompileTrust,
  detectLatexWorkshopRecipe,
} from '../src/compile-manager.js';

describe('LaTeX Workshop bridge, Workspace Trust & ShadowBuildManager (T3.1)', () => {
  it('detects LaTeX Workshop recipe and strips -shell-escape unless explicitly enabled', () => {
    const config = {
      recipes: [
        { name: 'xelatexmk', tools: ['xelatexmk'] },
        { name: 'pdflatex', tools: ['pdflatex'] },
      ],
      tools: [
        {
          name: 'xelatexmk',
          command: 'latexmk',
          args: ['-xelatex', '-shell-escape', '-interaction=nonstopmode', '%DOC%'],
        },
      ],
    };

    const safe = detectLatexWorkshopRecipe(config, false);
    expect(safe.source).toBe('latex-workshop');
    expect(safe.command).toBe('latexmk');
    expect(safe.engine).toBe('xelatex');
    expect(safe.strippedShellEscape).toBe(true);
    expect(safe.args).not.toContain('-shell-escape');
    expect(safe.args).toContain('-synctex=1');

    const trustedWithEscape = detectLatexWorkshopRecipe(config, true);
    expect(trustedWithEscape.strippedShellEscape).toBe(false);
    expect(trustedWithEscape.args).toContain('-shell-escape');

    const fallback = detectLatexWorkshopRecipe(undefined, false);
    expect(fallback.source).toBe('fallback');
    expect(fallback.command).toBe('latexmk');
  });

  it('enforces Workspace Trust before compilation', () => {
    expect(checkCompileTrust(false, true)).toEqual({
      allowed: false,
      allowShellEscape: false,
      reason: 'Workspace is untrusted. Trust this workspace before running LaTeX compilation.',
    });
    expect(checkCompileTrust(true, false)).toEqual({
      allowed: true,
      allowShellEscape: false,
    });
    expect(checkCompileTrust(true, true)).toEqual({
      allowed: true,
      allowShellEscape: true,
    });
  });

  it('debounces scheduled builds and cancels superseded in-flight builds', async () => {
    let calls = 0;
    const manager = new ShadowBuildManager(async (_root, opts) => {
      calls += 1;
      const myCall = calls;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 40);
        opts.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
      const aborted = opts.signal?.aborted === true;
      const res: RenderPdfResult = {
        ok: !aborted,
        hasWarnings: false,
        compileRoot: '/tmp/proj',
        rootTex: 'main.tex',
        mode: opts.mode ?? 'proposed',
        engine: 'pdflatex',
        outputDir: '/tmp/proj/rendered_pdfs',
        outDir: '/tmp/proj/rendered_pdfs',
        exitCode: aborted ? 1 : 0,
        durationMs: 10,
        logTail: `call-${myCall}`,
        ...(aborted ? { cancelled: true } : { pdfPath: `/tmp/proj/out-${myCall}.pdf` }),
      };
      return res;
    }, 30);

    // Debounced first call should be cancelled by second scheduled call
    const first = manager.scheduleBuild('/tmp/proj', { mode: 'proposed' });
    const second = manager.scheduleBuild('/tmp/proj', { mode: 'proposed' });

    const secondRes = await second;
    expect(secondRes.ok).toBe(true);
    expect(calls).toBe(1);
    expect(manager.getLatestResult('/tmp/proj', 'proposed')?.pdfPath).toBe('/tmp/proj/out-1.pdf');

    // Start immediate run and supersede it immediately
    const p3 = manager.runImmediate('/tmp/proj', { mode: 'proposed' });
    const p4 = manager.runImmediate('/tmp/proj', { mode: 'proposed' });
    const [r3, r4] = await Promise.all([p3, p4]);
    expect(r3.cancelled).toBe(true);
    expect(r4.ok).toBe(true);
    expect(manager.getLatestResult('/tmp/proj', 'proposed')?.pdfPath).toBe('/tmp/proj/out-3.pdf');
    void first;
    manager.dispose();
  });
});
