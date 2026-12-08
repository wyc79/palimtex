import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type RenderPdfResult,
  captureSourceSnapshot,
  initProject,
  planPdfArchiveCleanup,
  publishPdfBuild,
  updatePdfArchiveSettings,
} from '@palimtex/core';
import {
  PdfBuildSelection,
  ShadowBuildManager,
  checkCompileTrust,
  coreViewerLeaseClient,
  detectLatexWorkshopRecipe,
  resolveCompileConfig,
  useCompileSettings,
} from '../src/compile-manager.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function publishArchivedBuild(root: string, name: string, publishedAt: string): string {
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const pdfPath = path.join(root, 'compiled', `${name}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  return publishPdfBuild(
    root,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: publishedAt,
      publishedAt,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    },
  ).buildId;
}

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

  it('settles a compile from Workspace Trust, the shell-escape setting and the LaTeX Workshop recipe', () => {
    const workspace = (isTrusted: boolean, settings: Record<string, unknown>) => ({
      isTrusted,
      getConfiguration: (section: string) => ({
        get: <T>(key: string, fallback?: T) =>
          (`${section}.${key}` in settings ? settings[`${section}.${key}`] : fallback) as T,
      }),
    });
    const recipe = {
      'latex-workshop.latex.recipes': [{ name: 'xelatexmk', tools: ['xelatexmk'] }],
      'latex-workshop.latex.tools': [
        { name: 'xelatexmk', command: 'latexmk', args: ['-xelatex', '-shell-escape', '%DOC%'] },
      ],
    };
    expect(resolveCompileConfig(workspace(false, recipe))).toEqual({
      allowed: false,
      reason: 'Workspace is untrusted. Trust this workspace before running LaTeX compilation.',
      allowShellEscape: false,
    });
    expect(resolveCompileConfig(workspace(true, {}))).toEqual({
      allowed: true,
      allowShellEscape: false,
    });
    const safe = resolveCompileConfig(workspace(true, recipe));
    expect(safe).toMatchObject({ allowed: true, allowShellEscape: false });
    expect(safe.customCommand?.command).toBe('latexmk');
    expect(safe.customCommand?.args).not.toContain('-shell-escape');
    const escaped = resolveCompileConfig(
      workspace(true, { ...recipe, 'palimtex.allowShellEscape': true }),
    );
    expect(escaped).toMatchObject({ allowed: true, allowShellEscape: true });
    expect(escaped.customCommand?.args).toContain('-shell-escape');
  });

  it('makes the palimtex.engine setting the explicit engine of every build, unless the caller chose one (KF D15)', async () => {
    const workspace = (settings: Record<string, unknown>) => ({
      isTrusted: true,
      getConfiguration: (section: string) => ({
        get: <T>(key: string, fallback?: T) =>
          (`${section}.${key}` in settings ? settings[`${section}.${key}`] : fallback) as T,
      }),
    });
    expect(resolveCompileConfig(workspace({ 'palimtex.engine': 'xelatex' }))).toEqual({
      allowed: true,
      allowShellEscape: false,
      engine: 'xelatex',
    });
    // auto (the default) and a value that is no engine leave the choice to the document.
    expect(resolveCompileConfig(workspace({ 'palimtex.engine': 'auto' })).engine).toBeUndefined();
    expect(
      resolveCompileConfig(workspace({ 'palimtex.engine': 'context' })).engine,
    ).toBeUndefined();

    // PDF View's builds pass no engine: the build manager adds the setting to each.
    const seen: Array<string | undefined> = [];
    const manager = new ShadowBuildManager(async (_root, opts) => {
      seen.push(opts.engine);
      return {
        ok: true,
        hasWarnings: false,
        compileRoot: '/tmp/proj',
        rootTex: 'main.tex',
        mode: opts.mode ?? 'proposed',
        engine: 'pdflatex',
        outputDir: '',
        outDir: '',
        exitCode: 0,
        durationMs: 0,
        logTail: '',
      };
    }, 1);
    useCompileSettings(workspace({ 'palimtex.engine': 'lualatex' }));
    try {
      await manager.runImmediate('/tmp/proj', { mode: 'canonical' });
      await manager.runApart('/tmp/proj', { mode: 'canonical' });
      await manager.scheduleBuild('/tmp/proj', { mode: 'proposed' });
      await manager.runImmediate('/tmp/proj', { mode: 'canonical', engine: 'auto' });
      await manager.runImmediate('/tmp/proj', { mode: 'canonical', engine: 'xelatex' });
      useCompileSettings(workspace({}));
      await manager.runImmediate('/tmp/proj', { mode: 'canonical' });
    } finally {
      useCompileSettings(undefined);
      manager.dispose();
    }
    expect(seen).toEqual(['lualatex', 'lualatex', 'lualatex', 'lualatex', 'xelatex', undefined]);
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

  it("stops an immediate build when the caller's signal aborts (Cancel on its notification)", async () => {
    let seen: AbortSignal | undefined;
    const manager = new ShadowBuildManager(async (_root, opts) => {
      seen = opts.signal;
      await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve));
      return {
        ok: false,
        hasWarnings: false,
        compileRoot: '/tmp/proj',
        rootTex: 'main.tex',
        mode: 'canonical',
        engine: 'pdflatex',
        outputDir: '',
        outDir: '',
        exitCode: 1,
        durationMs: 0,
        logTail: '',
        cancelled: true,
      };
    });
    const caller = new AbortController();
    const running = manager.runImmediate('/tmp/proj', { mode: 'canonical', signal: caller.signal });
    caller.abort();
    expect((await running).cancelled).toBe(true);
    expect(seen?.aborted).toBe(true);
    manager.dispose();
  });
});

describe('PDF View build selection and viewer leases (Task 5)', () => {
  function fakeLeases() {
    const calls: string[] = [];
    let next = 0;
    return {
      calls,
      client: {
        acquire: (buildId: string) => {
          next += 1;
          calls.push(`acquire ${buildId} -> L${next}`);
          return `L${next}`;
        },
        renew: (leaseId: string) => {
          calls.push(`renew ${leaseId}`);
        },
        release: (leaseId: string) => {
          calls.push(`release ${leaseId}`);
        },
      },
    };
  }

  it('keeps an intentional historical selection until Open Latest, per mode stream', () => {
    const selection = new PdfBuildSelection(fakeLeases().client);
    expect(selection.followsLatest('canonical')).toBe(true);

    selection.openHistorical('canonical', 'BLD-0002');
    expect(selection.followsLatest('canonical')).toBe(false);
    expect(selection.historicalBuildId('canonical')).toBe('BLD-0002');
    // A later canonical publication must not replace the historical view.
    expect(selection.shouldDisplayPublished('canonical')).toBe(false);
    // Other mode streams keep following their latest builds.
    expect(selection.followsLatest('proposed')).toBe(true);
    expect(selection.shouldDisplayPublished('proposed')).toBe(true);

    selection.openLatest('canonical');
    expect(selection.followsLatest('canonical')).toBe(true);
    expect(selection.historicalBuildId('canonical')).toBeUndefined();
    expect(selection.shouldDisplayPublished('canonical')).toBe(true);
  });

  it('moves one viewer lease with the displayed build and releases it on dispose', () => {
    const leases = fakeLeases();
    const selection = new PdfBuildSelection(leases.client);

    selection.setDisplayedBuild('BLD-0001');
    selection.setDisplayedBuild('BLD-0001');
    selection.renewLease();
    selection.setDisplayedBuild('BLD-0002');
    selection.setDisplayedBuild(undefined);
    selection.setDisplayedBuild('BLD-0003');
    selection.dispose();
    selection.renewLease();
    selection.setDisplayedBuild('BLD-0004');

    expect(leases.calls).toEqual([
      'acquire BLD-0001 -> L1',
      'renew L1',
      'release L1',
      'acquire BLD-0002 -> L2',
      'release L2',
      'acquire BLD-0003 -> L3',
      'release L3',
    ]);
  });

  it('never lets a lease failure break viewing', () => {
    const selection = new PdfBuildSelection({
      acquire: () => {
        throw new Error('lock timeout');
      },
      renew: () => {
        throw new Error('gone');
      },
      release: () => {
        throw new Error('gone');
      },
    });
    expect(() => {
      selection.setDisplayedBuild('BLD-0001');
      selection.renewLease();
      selection.setDisplayedBuild('BLD-0002');
      selection.dispose();
    }).not.toThrow();
  });

  it('protects a displayed archived build from cleanup only while it is on screen', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-lease-'));
    tempDirs.push(root);
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
    );
    initProject(root, { rootTex: 'main.tex' });
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const old = publishArchivedBuild(root, 'old', '2026-11-20T12:00:00.000Z');
    publishArchivedBuild(root, 'latest', '2026-11-21T12:00:00.000Z');
    const reasonsFor = (buildId: string) =>
      planPdfArchiveCleanup(root)
        .builds.find((item) => item.buildId === buildId)!
        .reasons.map((reason) => reason.kind);
    expect(reasonsFor(old)).toEqual([]);

    const selection = new PdfBuildSelection(coreViewerLeaseClient(root));
    selection.openHistorical('canonical', old);
    selection.setDisplayedBuild(old);
    expect(reasonsFor(old)).toEqual(['viewer_lease']);

    selection.dispose();
    expect(reasonsFor(old)).toEqual([]);
  });
});
