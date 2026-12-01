import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureSourceSnapshot,
  getSourceSnapshot,
  initProject,
  readSnapshotSource,
} from '@palimtex/core';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeProject(): string {
  const root = makeTempDir('palimtex-snapshot-');
  fs.mkdirSync(path.join(root, 'sections'));
  fs.mkdirSync(path.join(root, 'styles'));
  fs.mkdirSync(path.join(root, 'figures'));
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    [
      '\\documentclass{article}',
      '\\usepackage{styles/local}',
      '\\begin{document}',
      '\\input{sections/intro}',
      '\\includegraphics{figures/plot.png}',
      '\\bibliography{references}',
      '\\end{document}',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), '\\section{Intro}\nOriginal.\n');
  fs.writeFileSync(path.join(root, 'styles', 'local.sty'), '\\ProvidesPackage{local}\n');
  fs.writeFileSync(path.join(root, 'references.bib'), '@article{x, title={Example}}\n');
  fs.writeFileSync(path.join(root, 'figures', 'plot.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(root, 'unused.tex'), 'This file is not part of the graph.\n');
  initProject(root);
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('deterministic historical source snapshots', () => {
  it('deduplicates identical graph-fallback content and changes identity only with navigable bytes', () => {
    const root = makeProject();
    const first = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const second = captureSourceSnapshot(root, { rootTex: 'main.tex' });

    expect(first.manifest.snapshotId).toMatch(/^SRC-[a-f0-9]{64}$/);
    expect(second.manifest.snapshotId).toBe(first.manifest.snapshotId);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.manifest.createdAt).toBe(first.manifest.createdAt);
    expect(first.manifest.files.map((file) => file.relPath)).toEqual([
      'main.tex',
      'references.bib',
      'sections/intro.tex',
      'styles/local.sty',
    ]);
    expect(first.manifest.files.every((file) => file.storedRelPath.startsWith('source/'))).toBe(
      true,
    );
    expect(first.inventory.inputs.map((input) => input.logicalPath)).toContain('figures/plot.png');
    expect(first.inventory.inputs.map((input) => input.logicalPath)).not.toContain('unused.tex');

    fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), '\\section{Intro}\nChanged.\n');
    const changed = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    expect(changed.manifest.snapshotId).not.toBe(first.manifest.snapshotId);
    expect(changed.inventory.sourceStateHash).not.toBe(first.inventory.sourceStateHash);
  });

  it('leaves commented-out images out of the graph-fallback inventory', () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'figures', 'retired.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(root, 'figures', 'spaced.png'), Buffer.from([137, 80, 78, 71]));
    fs.appendFileSync(
      path.join(root, 'sections', 'intro.tex'),
      '% \\includegraphics{figures/retired.png}\n\\includegraphics* [width=2cm] {figures/spaced}\n',
    );
    const inputs = captureSourceSnapshot(root, { rootTex: 'main.tex' }).inventory.inputs.map(
      (input) => input.logicalPath,
    );
    expect(inputs).toContain('figures/spaced.png');
    expect(inputs).not.toContain('figures/retired.png');
  });

  it('uses recorder inputs, stores generated TeX under _generated, and rejects escaping junctions', () => {
    const root = makeProject();
    const outside = makeTempDir('palimtex-snapshot-external-');
    fs.writeFileSync(path.join(outside, 'external.sty'), '\\ProvidesPackage{external}\n');
    fs.symlinkSync(path.join(root, 'styles'), path.join(root, 'linked-styles'), 'junction');
    fs.symlinkSync(outside, path.join(root, 'outside-link'), 'junction');
    fs.mkdirSync(path.join(root, 'generated'));
    fs.writeFileSync(path.join(root, 'generated', 'diff.tex'), '\\section{Generated diff}\n');
    fs.writeFileSync(path.join(root, 'main.aux'), '\\relax\n');
    const recorderPath = path.join(root, 'main.fls');
    fs.writeFileSync(
      recorderPath,
      [
        'INPUT main.tex',
        'INPUT linked-styles/local.sty',
        'INPUT outside-link/external.sty',
        'INPUT figures/plot.png',
        'INPUT main.aux',
      ].join('\n'),
    );

    const capture = captureSourceSnapshot(root, {
      rootTex: 'main.tex',
      recorderPath,
      generatedSources: [
        { relPath: 'diff.tex', sourcePath: path.join(root, 'generated', 'diff.tex') },
      ],
    });

    expect(capture.inventory.recorderUsed).toBe(true);
    expect(capture.inventory.inputs.map((input) => input.logicalPath)).not.toContain('main.aux');
    expect(capture.manifest.files.map((file) => file.relPath)).toEqual([
      '_generated/diff.tex',
      'linked-styles/local.sty',
      'main.tex',
    ]);
    expect(capture.manifest.externalInputs).toEqual([
      { logicalPath: 'outside-link/external.sty', available: false },
    ]);
    expect(readSnapshotSource(root, capture.manifest.snapshotId, '_generated/diff.tex')).toContain(
      'Generated diff',
    );
    expect(readSnapshotSource(root, capture.manifest.snapshotId, 'outside-link/external.sty')).toBe(
      null,
    );
    expect(() =>
      captureSourceSnapshot(root, {
        rootTex: 'main.tex',
        generatedSources: [
          { relPath: 'outside.tex', sourcePath: path.join(outside, 'external.sty') },
        ],
      }),
    ).toThrow(/contained/i);
  });

  it('verifies manifests and stored source hashes before returning historical text', () => {
    const root = makeProject();
    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const id = capture.manifest.snapshotId;
    expect(getSourceSnapshot(root, id)).toEqual(capture.manifest);
    expect(readSnapshotSource(root, id, 'sections/intro.tex')).toContain('Original.');
    expect(readSnapshotSource(root, id, '../main.tex')).toBeNull();

    const introEntry = capture.manifest.files.find(
      (file) => file.relPath === 'sections/intro.tex',
    )!;
    fs.writeFileSync(path.join(capture.snapshotDir, introEntry.storedRelPath), 'tampered\n');
    expect(readSnapshotSource(root, id, 'sections/intro.tex')).toBeNull();

    const manifestPath = path.join(capture.snapshotDir, 'manifest.json');
    const tamperedManifest = { ...capture.manifest, rootTex: 'other.tex' };
    fs.writeFileSync(manifestPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`);
    expect(getSourceSnapshot(root, id)).toBeNull();
  });

  it('rejects traversal roots and stored-source junctions that escape the managed snapshot', () => {
    const root = makeProject();
    const outside = makeTempDir('palimtex-snapshot-read-escape-');
    fs.writeFileSync(path.join(outside, 'main.tex'), '\\documentclass{article}\n');
    expect(() =>
      captureSourceSnapshot(root, {
        rootTex: toRelative(root, path.join(outside, 'main.tex')),
      }),
    ).toThrow(/contained/i);

    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const storedSections = path.join(capture.snapshotDir, 'source', 'sections');
    const escapedSections = path.join(outside, 'sections');
    fs.mkdirSync(escapedSections);
    fs.writeFileSync(
      path.join(escapedSections, 'intro.tex'),
      fs.readFileSync(path.join(root, 'sections', 'intro.tex')),
    );
    fs.rmSync(storedSections, { recursive: true });
    fs.symlinkSync(escapedSections, storedSections, 'junction');
    expect(readSnapshotSource(root, capture.manifest.snapshotId, 'sections/intro.tex')).toBeNull();
  });
});

function toRelative(from: string, target: string): string {
  return path.relative(from, target);
}
