/**
 * Known failures from earlier reports, replayed in-process on a project shaped like the one
 * they came from (tests/fixtures/two-doc-paper), each with variations of the original
 * conditions. Catalog: docs/known-failures.md.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasPendingRedlineChanges,
  initProject,
  listPdfBuilds,
  makeOp,
  proposeRevisions,
  renderPdf,
  setProjectRoots,
  verifyProject,
} from '@palimtex/core';

/**
 * Online-only placeholders (Google Drive and other File Provider folders on macOS) fail to copy
 * when the on-demand download is cancelled. A real placeholder cannot be made in a test, so
 * copying any file whose name contains the marker fails the same way, after leaving an empty
 * destination behind.
 */
const MARKER = 'cloud-only';
const failCode = vi.hoisted(() => ({ value: 'ECANCELED' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const copyFileSync: typeof actual.copyFileSync = (src, dst, mode) => {
    if (String(src).includes('cloud-only')) {
      actual.writeFileSync(dst, '');
      throw Object.assign(new Error(`${failCode.value}: operation canceled, copyfile`), {
        code: failCode.value,
      });
    }
    actual.copyFileSync(src, dst, mode);
  };
  return { ...actual, copyFileSync };
});

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const ACTOR = { kind: 'human' as const, name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  failCode.value = 'ECANCELED';
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-core-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

/** Turn an existing file into a stand-in for an online-only placeholder. */
function makePlaceholder(dir: string, rel: string): string {
  const parsed = path.posix.parse(rel);
  const placeholder = path.posix.join(parsed.dir, `${MARKER}-${parsed.base}`);
  fs.mkdirSync(path.join(dir, parsed.dir), { recursive: true });
  if (fs.existsSync(path.join(dir, rel))) {
    fs.renameSync(path.join(dir, rel), path.join(dir, placeholder));
  } else {
    fs.writeFileSync(path.join(dir, placeholder), 'placeholder\n');
  }
  return placeholder;
}

describe('KF-O1 "ECANCELED: operation canceled, copyfile …/backup/…tex -> …/palimtex/build/…"', () => {
  it.each([
    [
      'v1: an old backup .tex (the original report)',
      'src/backup_old/discussion_old.tex',
      'ECANCELED',
    ],
    ['v2: the same file failing with EDEADLK', 'src/backup_old/discussion_old.tex', 'EDEADLK'],
    [
      'v3: a placeholder nested deeper in a backup folder',
      'src/backup_old/2019/notes.tex',
      'ECANCELED',
    ],
    ['v4: an unused .bib file', 'src/extra.bib', 'ECANCELED'],
    ['v5: an unused image', 'src/figures/unused/old_plot.png', 'EDEADLK'],
  ])(
    '%s does not stop the render and is reported',
    (_label, rel, code) => {
      const dir = project();
      failCode.value = code;
      const placeholder = makePlaceholder(dir, rel);
      const result = renderPdf(dir, { mode: 'canonical' });
      expect(result.ok).toBe(true);
      expect(result.warningsSummary).toContain(placeholder);
    },
    120000,
  );

  it('v6: the supplement renders too when the main text folder holds a placeholder', () => {
    const dir = project();
    const placeholder = makePlaceholder(dir, 'src/backup_old/discussion_old.tex');
    const result = renderPdf(dir, { mode: 'canonical', rootTex: SUPP });
    expect(result.ok).toBe(true);
    expect(result.warningsSummary).toContain(placeholder);
  }, 120000);

  it('v7: verify --compile reports the skipped file as a warning, not an error', () => {
    const dir = project();
    const placeholder = makePlaceholder(dir, 'src/backup_old/discussion_old.tex');
    const report = verifyProject(dir, { shadowCompile: true, rootTex: MAIN });
    expect(report.summary.shadowCompile?.ok).toBe(true);
    const finding = report.findings.find((f) => f.code === 'CLOUD_FILES_UNAVAILABLE');
    expect(finding?.severity).toBe('warning');
    expect(finding?.message).toContain(placeholder);
  }, 120000);

  it('v8: a placeholder the document needs is named as making the PDF incomplete', () => {
    const dir = project();
    fs.renameSync(
      path.join(dir, 'src', 'figures', 'main', 'diagram.png'),
      path.join(dir, 'src', 'figures', 'main', `${MARKER}-diagram.png`),
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'sections', 'approach.tex'),
      fs
        .readFileSync(path.join(dir, 'src', 'sections', 'approach.tex'), 'utf8')
        .replace('figures/main/diagram', `figures/main/${MARKER}-diagram`),
    );
    const result = renderPdf(dir, { mode: 'canonical' });
    // TeX still writes a PDF, so it is shown, but the warning must say a figure is missing.
    expect(result.hasWarnings).toBe(true);
    expect(result.warningsSummary).toContain(
      `The PDF is incomplete: the build needed src/figures/main/${MARKER}-diagram.png`,
    );
  }, 120000);
});

describe('KF-O3 "still no archive folder in the rendered folder"', () => {
  it('v1: two renders leave the latest copy on top and both versions under archive/<date>/', () => {
    const dir = project();
    const first = renderPdf(dir, { mode: 'canonical' });
    fs.appendFileSync(path.join(dir, MAIN), '% second version\n');
    const second = renderPdf(dir, { mode: 'canonical' });
    expect([first.ok, second.ok]).toEqual([true, true]);
    const rendered = path.join(dir, 'palimtex', 'rendered');
    expect(fs.existsSync(path.join(rendered, 'article.pdf'))).toBe(true);
    const dates = fs.readdirSync(path.join(rendered, 'archive'));
    expect(dates).toHaveLength(1);
    const archived = fs.readdirSync(path.join(rendered, 'archive', dates[0]!));
    expect(archived.filter((name) => /^article_\d{6}(-\d+)?\.pdf$/.test(name))).toHaveLength(2);
  }, 180000);

  it('v3: rendering the same text again keeps one archived copy, not one per render', () => {
    const dir = project();
    const first = renderPdf(dir, { mode: 'canonical' });
    const again = renderPdf(dir, { mode: 'canonical' });
    expect(again.archiveCleanup?.removedBuildIds).toEqual([first.buildId]);
    const rendered = path.join(dir, 'palimtex', 'rendered');
    const [day] = fs.readdirSync(path.join(rendered, 'archive'));
    expect(
      fs
        .readdirSync(path.join(rendered, 'archive', day!))
        .filter((name) => /^article_\d{6}(-\d+)?\.pdf$/.test(name)),
    ).toHaveLength(1);
    expect(fs.existsSync(path.join(rendered, 'article.pdf'))).toBe(true);
  }, 180000);

  it('v2: the supplement gets its own latest copy and archive entry in the same folder', () => {
    const dir = project();
    renderPdf(dir, { mode: 'canonical' });
    expect(renderPdf(dir, { mode: 'canonical', rootTex: SUPP }).ok).toBe(true);
    const rendered = path.join(dir, 'palimtex', 'rendered');
    expect(fs.existsSync(path.join(rendered, 'article.pdf'))).toBe(true);
    expect(fs.existsSync(path.join(rendered, 'supplement.pdf'))).toBe(true);
    expect(
      listPdfBuilds(dir)
        .map((b) => b.rootTex)
        .sort(),
    ).toEqual(['article.tex', 'supplement.tex']);
  }, 180000);
});

describe('KF-O4 "the Redline PDF should only render when there are changes in Document View"', () => {
  function suggest(dir: string, rel: string, find: string, replacement: string): void {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const at = text.indexOf(find);
    proposeRevisions(dir, ACTOR, {
      batchName: 'Wording',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, rel, at, at + find.length, replacement, 'replace')],
          explanation: 'x',
        },
      ],
    });
  }
  const pending = (dir: string, rootTex: string) =>
    hasPendingRedlineChanges(dir, { compileRoot: path.join(dir, 'src'), rootTex });

  it('v1: no suggestions: neither document has a Redline', () => {
    const dir = project();
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([false, false]);
    expect(renderPdf(dir, { mode: 'redline' })).toMatchObject({
      ok: false,
      noRedlineChanges: true,
    });
  });

  it('v2: a suggestion in a section file of the main text gives only the main text a Redline', () => {
    const dir = project();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([true, false]);
  });

  it('v3: a suggestion in the supplement gives only the supplement a Redline', () => {
    const dir = project();
    suggest(dir, SUPP, 'Error rate by shift.', 'Errors by shift.');
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([false, true]);
  });

  it('v4: a no-op suggestion (same text) does not count as a change', () => {
    const dir = project();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'shortened');
    expect(pending(dir, 'article.tex')).toBe(false);
  });
});
