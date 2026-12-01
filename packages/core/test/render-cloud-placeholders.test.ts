import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RenderProgress, initProject, renderPdf, verifyProject } from '@palimtex/core';

/**
 * Cloud-only placeholders (Google Drive / iCloud / Dropbox File Provider on macOS) fail with
 * ECANCELED when the provider cancels the on-demand download. A real placeholder cannot be
 * created in a test, so copies of sources whose name contains this marker fail the same way,
 * leaving an empty destination behind as a worst case.
 */
const UNAVAILABLE_MARKER = 'cloud-only';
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

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cloud-test-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

/** Whether `relPath` exists in the folder TeX compiles in, checked as TeX starts. */
function inBuildTree(relPath: string): {
  onProgress: (progress: RenderProgress) => void;
  present: () => boolean | undefined;
} {
  let present: boolean | undefined;
  return {
    onProgress: (progress) => {
      if (progress.step === 'compiling') {
        present = fs.existsSync(path.join(progress.workDir, relPath));
      }
    },
    present: () => present,
  };
}

afterEach(() => {
  failCode.value = 'ECANCELED';
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('shadow builds over cloud-only placeholder files', () => {
  it('renders when an unused file cannot be downloaded and reports the skipped file', () => {
    const dir = copyBasicPaper();
    // Not a backup folder: builds leave those out without reading them.
    const skippedRel = `notes/${UNAVAILABLE_MARKER}-discussion.tex`;
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, skippedRel), 'old notes\n');
    const tree = inBuildTree(skippedRel);

    const result = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      onProgress: tree.onProgress,
    });

    expect(result.ok).toBe(true);
    expect(result.hasWarnings).toBe(true);
    expect(result.warningsSummary).toContain(skippedRel);
    expect(tree.present()).toBe(false);
  });

  it('names the unavailable file when the build needs it instead of compiling an empty copy', () => {
    const dir = copyBasicPaper();
    const neededRel = `sections/${UNAVAILABLE_MARKER}-conclusion.tex`;
    fs.renameSync(path.join(dir, 'sections/conclusion.tex'), path.join(dir, neededRel));
    const mainPath = path.join(dir, 'main.tex');
    fs.writeFileSync(
      mainPath,
      fs
        .readFileSync(mainPath, 'utf8')
        .replace(
          '\\input{sections/conclusion}',
          `\\input{sections/${UNAVAILABLE_MARKER}-conclusion}`,
        ),
    );

    const tree = inBuildTree(neededRel);
    const result = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      onProgress: tree.onProgress,
    });

    expect(result.ok).toBe(false);
    expect(result.warningsSummary).toContain(neededRel);
    expect(tree.present()).toBe(false);
  });

  it('still fails fast on ordinary copy errors', () => {
    const dir = copyBasicPaper();
    fs.writeFileSync(path.join(dir, `${UNAVAILABLE_MARKER}-notes.txt`), 'notes\n');
    failCode.value = 'EACCES';

    expect(() => renderPdf(dir, { mode: 'canonical', timestamp: false })).toThrow(/EACCES/);
  });

  it('reports skipped files from the verify shadow compile', () => {
    const dir = copyBasicPaper();
    const skippedRel = `notes/${UNAVAILABLE_MARKER}-discussion.tex`;
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, skippedRel), 'old notes\n');

    const report = verifyProject(dir, { shadowCompile: true });

    expect(report.summary.shadowCompile?.ok).toBe(true);
    const finding = report.findings.find((f) => f.code === 'CLOUD_FILES_UNAVAILABLE');
    expect(finding?.severity).toBe('warning');
    expect(finding?.message).toContain(skippedRel);
  });
});
