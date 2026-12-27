import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  captureSourceSnapshot,
  computeSourceSnapshotIdentity,
  getSourceSnapshot,
  initProject,
  readSnapshotFile,
  readSnapshotSource,
  restoreSnapshotFiles,
  sha256,
} from '@palimtex/core';
import { blobsDir, findBlob, readBlob, storeBlob } from '../src/snapshots/blobs.js';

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
    // Each file is stored once in the content-addressed blob store (not a copy per snapshot).
    expect(first.manifest.schemaVersion).toBe(2);
    expect(first.manifest.files.every((file) => file.storedRelPath === undefined)).toBe(true);
    expect(
      first.manifest.files.every((file) => readBlob(root, file.sha256)?.length === file.bytes),
    ).toBe(true);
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

  it('stores the .bib and local .bst BibTeX read (its .blg), which the recorder does not list', () => {
    const root = makeProject();
    fs.writeFileSync(path.join(root, 'styles', 'house.bst'), 'ENTRY { title } { } { label }\n');
    const recorderPath = path.join(root, 'main.fls');
    fs.writeFileSync(recorderPath, 'INPUT main.tex\nINPUT sections/intro.tex\n');
    fs.writeFileSync(
      path.join(root, 'main.blg'),
      [
        'This is BibTeX, Version 0.99d (TeX Live 2024)',
        'Capacity: max_strings=200000, hash_size=200000, hash_prime=170003',
        'The top-level auxiliary file: main.aux',
        'The style file: styles/house.bst',
        'Database file #1: references.bib',
        // Not in the project (found elsewhere, or not at all): never stored.
        'Database file #2: elsewhere.bib',
        "I couldn't open database file elsewhere.bib",
        "You've used 1 entry,",
      ].join('\n'),
    );

    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex', recorderPath });

    expect(capture.manifest.files.map((file) => file.relPath)).toEqual([
      'main.tex',
      'references.bib',
      'sections/intro.tex',
      'styles/house.bst',
    ]);
    expect(capture.manifest.externalInputs).toEqual([]);
    expect(readSnapshotSource(root, capture.manifest.snapshotId, 'references.bib')).toContain(
      'Example',
    );
  });

  it('stores the data sources biber was given (its .bcf)', () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, 'bib'));
    fs.writeFileSync(path.join(root, 'bib', 'library.bib'), '@book{y, title={Invented}}\n');
    const recorderPath = path.join(root, 'main.fls');
    fs.writeFileSync(recorderPath, 'INPUT main.tex\n');
    fs.writeFileSync(
      path.join(root, 'main.bcf'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<bcf:controlfile version="3.11" bltxversion="3.20">',
        '  <bcf:bibdata section="0">',
        '    <bcf:datasource type="file" datatype="bibtex" glob="false">bib/library.bib</bcf:datasource>',
        '  </bcf:bibdata>',
        '</bcf:controlfile>',
      ].join('\n'),
    );

    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex', recorderPath });

    expect(capture.manifest.files.map((file) => file.relPath)).toEqual([
      'bib/library.bib',
      'main.tex',
    ]);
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
    fs.writeFileSync(findBlob(root, introEntry.sha256)!, 'tampered\n');
    expect(readSnapshotSource(root, id, 'sections/intro.tex')).toBeNull();

    const manifestPath = path.join(capture.snapshotDir, 'manifest.json');
    const tamperedManifest = { ...capture.manifest, rootTex: 'other.tex' };
    fs.writeFileSync(manifestPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`);
    expect(getSourceSnapshot(root, id)).toBeNull();
  });

  it('verifies a full-copy snapshot folder (schema 1) the same way', () => {
    const root = makeProject();
    const legacy = writeLegacySnapshot(root, 'main.tex', {
      'main.tex': '\\documentclass{article}\n\\input{sections/intro}\n',
      'sections/intro.tex': '\\section{Intro}\nOriginal.\n',
    });
    expect(getSourceSnapshot(root, legacy.snapshotId)).toMatchObject({ schemaVersion: 1 });
    expect(readSnapshotSource(root, legacy.snapshotId, 'sections/intro.tex')).toContain(
      'Original.',
    );
    expect(readSnapshotSource(root, legacy.snapshotId, '../main.tex')).toBeNull();

    fs.writeFileSync(path.join(legacy.dir, 'source', 'sections', 'intro.tex'), 'tampered\n');
    expect(readSnapshotSource(root, legacy.snapshotId, 'sections/intro.tex')).toBeNull();

    const manifestPath = path.join(legacy.dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { rootTex: string };
    fs.writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, rootTex: 'other.tex' })}\n`);
    expect(getSourceSnapshot(root, legacy.snapshotId)).toBeNull();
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

    const legacy = writeLegacySnapshot(root, 'main.tex', {
      'main.tex': '\\documentclass{article}\n\\input{sections/intro}\n',
      'sections/intro.tex': fs.readFileSync(path.join(root, 'sections', 'intro.tex'), 'utf8'),
    });
    const storedSections = path.join(legacy.dir, 'source', 'sections');
    const escapedSections = path.join(outside, 'sections');
    fs.mkdirSync(escapedSections);
    fs.writeFileSync(
      path.join(escapedSections, 'intro.tex'),
      fs.readFileSync(path.join(root, 'sections', 'intro.tex')),
    );
    fs.rmSync(storedSections, { recursive: true });
    fs.symlinkSync(escapedSections, storedSections, 'junction');
    expect(readSnapshotSource(root, legacy.snapshotId, 'sections/intro.tex')).toBeNull();

    // The blob store is checked the same way: a blobs folder linked outside is not read.
    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    expect(readSnapshotSource(root, capture.manifest.snapshotId, 'sections/intro.tex')).toContain(
      'Original.',
    );
    const escapedBlobs = path.join(outside, 'blobs');
    fs.cpSync(blobsDir(root), escapedBlobs, { recursive: true });
    fs.rmSync(blobsDir(root), { recursive: true });
    fs.symlinkSync(escapedBlobs, blobsDir(root), 'junction');
    expect(readSnapshotSource(root, capture.manifest.snapshotId, 'sections/intro.tex')).toBeNull();
  });
});

describe('content-addressed blob store (text versions A1)', () => {
  it('round-trips any content byte for byte, text or binary', () => {
    const root = makeProject();
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 4096 }),
        fc.constantFrom('text' as const, 'binary' as const),
        (bytes, kind) => {
          const data = Buffer.from(bytes);
          const stored = storeBlob(root, data, kind);
          expect(stored.sha256).toBe(sha256(data));
          expect(readBlob(root, stored.sha256)!.equals(data)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('gives the same content the same blob, stored once and never rewritten', () => {
    const root = makeProject();
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 2048 }), (text) => {
        const data = Buffer.from(text, 'utf8');
        const first = storeBlob(root, data, 'text');
        const file = findBlob(root, first.sha256)!;
        const before = fs.statSync(file);
        const again = storeBlob(root, Buffer.from(text, 'utf8'), 'binary');
        expect(again.sha256).toBe(first.sha256);
        expect(again.written).toBe(false);
        expect(findBlob(root, again.sha256)).toBe(file);
        expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
        expect(fs.readdirSync(blobsDir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it('gzips text, keeps incompressible binaries raw and compresses binaries that shrink well', () => {
    const root = makeProject();
    const text = storeBlob(root, Buffer.from('\\section{Intro}\nSome text.\n'.repeat(50)), 'text');
    expect(text.compressed).toBe(true);
    expect(findBlob(root, text.sha256)).toMatch(/\.gz$/);
    const random = storeBlob(root, randomBytes(8192), 'binary');
    expect(random.compressed).toBe(false);
    expect(path.basename(findBlob(root, random.sha256)!)).toBe(random.sha256);
    const eps = storeBlob(
      root,
      Buffer.from('%!PS-Adobe-3.0 EPSF\n0 0 moveto\n'.repeat(400)),
      'binary',
    );
    expect(eps.compressed).toBe(true);
    expect(eps.storedBytes).toBeLessThan(eps.bytes / 2);
  });

  it('stores figures too, each distinct file once across versions, and gives them back', () => {
    const root = makeProject();
    const first = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    expect(first.manifest.binaryFiles?.map((file) => file.relPath)).toEqual(['figures/plot.png']);
    expect(readSnapshotFile(root, first.manifest.snapshotId, 'figures/plot.png')).toEqual(
      Buffer.from([137, 80, 78, 71]),
    );
    const blobCount = () => fs.readdirSync(blobsDir(root)).length;
    const afterFirst = blobCount();
    expect(afterFirst).toBe(5);

    // Three more versions changing one section: one new blob each, the rest shared.
    for (const word of ['Two', 'Three', 'Four']) {
      fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), `\\section{Intro}\n${word}.\n`);
      captureSourceSnapshot(root, { rootTex: 'main.tex' });
    }
    expect(blobCount()).toBe(afterFirst + 3);

    // A changed figure is a new version with its own figure; the old version keeps the old one.
    fs.writeFileSync(path.join(root, 'figures', 'plot.png'), Buffer.from([137, 80, 78, 71, 1]));
    const changedFigure = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    expect(changedFigure.manifest.snapshotId).not.toBe(first.manifest.snapshotId);
    expect(readSnapshotFile(root, first.manifest.snapshotId, 'figures/plot.png')).toEqual(
      Buffer.from([137, 80, 78, 71]),
    );
    expect(readSnapshotFile(root, changedFigure.manifest.snapshotId, 'figures/plot.png')).toEqual(
      Buffer.from([137, 80, 78, 71, 1]),
    );
  });

  it('identifies a version by its text and figures; without figures the identity is unchanged', () => {
    const root = makeProject();
    const before = computeSourceSnapshotIdentity(root, { rootTex: 'main.tex' }).snapshotId;
    fs.writeFileSync(path.join(root, 'figures', 'plot.png'), Buffer.from([1, 2, 3]));
    const after = computeSourceSnapshotIdentity(root, { rootTex: 'main.tex' }).snapshotId;
    expect(after).not.toBe(before);

    // A project without figures keeps the identity schema-1 snapshots had (text only).
    const plain = makeTempDir('palimtex-snapshot-plain-');
    fs.writeFileSync(path.join(plain, 'main.tex'), '\\documentclass{article}\nPlain.\n');
    initProject(plain);
    const capture = captureSourceSnapshot(plain, { rootTex: 'main.tex' });
    const files = capture.manifest.files.map(({ relPath, sha256: digest, bytes }) => ({
      relPath,
      sha256: digest,
      bytes,
    }));
    expect(capture.manifest.snapshotId).toBe(
      `SRC-${sha256(canonicalJson({ rootTex: 'main.tex', files }))}`,
    );
    expect(capture.manifest.binaryFiles).toBeUndefined();
  });

  it('restores a version into a folder, and names the files it could not read', () => {
    const root = makeProject();
    const capture = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const target = makeTempDir('palimtex-snapshot-restore-');
    const intro = capture.manifest.files.find((file) => file.relPath === 'sections/intro.tex')!;
    fs.rmSync(findBlob(root, intro.sha256)!);
    const restored = restoreSnapshotFiles(root, capture.manifest.snapshotId, target);
    expect(restored.restored).toEqual([
      'figures/plot.png',
      'main.tex',
      'references.bib',
      'styles/local.sty',
    ]);
    expect(restored.unreadable).toEqual(['sections/intro.tex']);
    expect(fs.readFileSync(path.join(target, 'figures', 'plot.png'))).toEqual(
      Buffer.from([137, 80, 78, 71]),
    );
    expect(fs.existsSync(path.join(target, 'sections', 'intro.tex'))).toBe(false);
  });
});

/** A snapshot folder as PalimTeX wrote them before the blob store (schema 1, full copies). */
function writeLegacySnapshot(
  root: string,
  rootTex: string,
  contents: Record<string, string>,
): { snapshotId: string; dir: string } {
  const files = Object.keys(contents)
    .sort((a, b) => a.localeCompare(b))
    .map((relPath) => {
      const data = Buffer.from(contents[relPath]!, 'utf8');
      return {
        relPath,
        sha256: sha256(data),
        bytes: data.length,
        storedRelPath: `source/${relPath}`,
      };
    });
  const contentHash = sha256(
    canonicalJson({
      rootTex,
      files: files.map(({ relPath, sha256: digest, bytes }) => ({
        relPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
  const snapshotId = `SRC-${contentHash}`;
  const dir = path.join(root, 'palimtex', 'snapshots', snapshotId);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file.storedRelPath)), { recursive: true });
    fs.writeFileSync(path.join(dir, file.storedRelPath), contents[file.relPath]!);
  }
  const manifest = {
    schemaVersion: 1,
    snapshotId,
    rootTex,
    createdAt: '2026-11-01T00:00:00.000Z',
    files,
    externalInputs: [],
    contentHash,
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { snapshotId, dir };
}

function toRelative(from: string, target: string): string {
  return path.relative(from, target);
}

describe('KF-D152 a version’s folder without its list of files does not keep the text from being stored', () => {
  const noted = (at: string) => `${JSON.stringify({ at })}\n`;
  /** The text as it is now, stored before, with only `left` in its folder. */
  function withLeft(left: (dir: string, manifest: Buffer) => void) {
    const root = makeProject();
    const { manifest, snapshotDir } = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const whole = fs.readFileSync(path.join(snapshotDir, 'manifest.json'));
    fs.rmSync(blobsDir(root), { recursive: true });
    for (const name of fs.readdirSync(snapshotDir)) fs.rmSync(path.join(snapshotDir, name));
    left(snapshotDir, whole);
    return { root, dir: snapshotDir, id: manifest.snapshotId };
  }
  const store = (root: string) => captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const put = (name: string, data: string | Buffer) => (dir: string) =>
    fs.writeFileSync(path.join(dir, name), data);
  const manifestOf = (dir: string) => path.join(dir, 'manifest.json');

  const LEFT: Record<string, (dir: string, whole: Buffer) => void> = {
    'only the note that it was stored again (original)': put(
      'again.json',
      noted('2026-12-20T09:00:00.000Z'),
    ),
    'only the note of a day': put(
      'day-main-2026-12-20.json',
      JSON.stringify({ at: '2026-12-20T09:00:00.000Z', savedAt: '2026-12-20T09:00:00.000Z' }),
    ),
    'nothing at all': () => undefined,
    'an empty list': put('manifest.json', ''),
    'a list cut short': (dir, whole) =>
      put('manifest.json', whole.subarray(0, whole.length >> 1))(dir),
    'a list of something else': put('manifest.json', '{"files":[]}\n'),
  };
  it.each(Object.keys(LEFT))('v1: %s: the text is stored, and can be opened again', (left) => {
    const { root, dir, id } = withLeft(LEFT[left]!);
    const besides = fs.readdirSync(dir).filter((name) => name !== 'manifest.json');
    const stored = store(root);
    expect(stored).toMatchObject({ deduplicated: false, manifest: { snapshotId: id } });
    expect(getSourceSnapshot(root, id)).toEqual(stored.manifest);
    expect(readSnapshotSource(root, id, 'sections/intro.tex')).toContain('Original.');
    const target = makeTempDir('palimtex-restored-');
    expect(restoreSnapshotFiles(root, id, target).unreadable).toEqual([]);
    // The notes beside it tell of other computers, and stay.
    expect(fs.readdirSync(dir)).toEqual([...besides, 'manifest.json'].sort());
    expect(store(root)).toMatchObject({ deduplicated: true });
  });

  it('v2: a list that cannot be opened, or a folder that cannot be written to: said in words, and nothing is written', () => {
    const cannot: Array<[string, (dir: string) => () => void, RegExp]> = [
      [
        'the list',
        (dir) => {
          fs.chmodSync(manifestOf(dir), 0o000);
          return () => fs.chmodSync(manifestOf(dir), 0o644);
        },
        /cannot be opened \(no permission\)\. Make sure that you may open and change the files in palimtex\/snapshots, then try again\.$/,
      ],
      [
        'the folder',
        (dir) => {
          fs.rmSync(manifestOf(dir));
          fs.chmodSync(dir, 0o555);
          return () => fs.chmodSync(dir, 0o755);
        },
        /cannot be completed \(.+\)\. Make sure that you may open and change the files in palimtex\/snapshots, then try again\.$/,
      ],
    ];
    for (const [what, damage, words] of cannot) {
      const { root, dir, id } = withLeft((at, whole) => fs.writeFileSync(manifestOf(at), whole));
      const undo = damage(dir);
      let message = '';
      try {
        store(root);
      } catch (error) {
        ({ message } = error as Error);
      }
      undo();
      expect([what, message]).toEqual([what, expect.stringMatching(words)]);
      expect(message).toMatch(/^This text could not be stored: what PalimTeX stored of it before /);
      expect(message).not.toContain(root);
      expect(message).not.toContain('SRC-');
      expect(store(root).manifest.snapshotId).toBe(id);
    }
  });

  it('v3: a list that a newer PalimTeX wrote is not written over', () => {
    const newer = `${JSON.stringify({ schemaVersion: 9, files: 'as it has them' })}\n`;
    const { root, dir } = withLeft(put('manifest.json', newer));
    expect(() => store(root)).toThrowError(
      /^This text could not be stored: a newer PalimTeX stored it before\. Update PalimTeX on this computer, then try again\.$/,
    );
    expect(fs.readFileSync(manifestOf(dir), 'utf8')).toBe(newer);
  });
});
