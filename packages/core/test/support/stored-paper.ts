import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import {
  captureSourceSnapshot,
  getSourceSnapshot,
  initProject,
  publishPdfBuild,
  restoreSnapshotFiles,
  setProjectRoots,
  type EventActor,
  type PdfBuildRecord,
  type PdfBuildType,
} from '@palimtex/core';

/** An invented paper with stored versions and stand-in PDFs, for the tests of the cleanup. */

const FIXTURE = fileURLToPath(new URL('../../../../tests/fixtures/two-doc-paper', import.meta.url));
export const SYSTEM: EventActor = { kind: 'system', name: 'cleanup-test' };
export const PERSON: EventActor = { kind: 'human', name: 'reviewer' };
export const MAIN = 'src/article.tex';
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const tempDirs: string[] = [];

/** Past the hour a stored file is left alone after it was written. */
export const later = () => new Date(Date.now() + 2 * HOUR).toISOString();
export const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cleanup-'));
  tempDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
}

export function paper(): string {
  const dir = tempDir();
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [{ path: MAIN, role: 'main' }]);
  return dir;
}

export const SECTION = path.join('sections', 'approach.tex');
/** The paper's section on the approach (which shows a figure), ending with `text`. */
export const sectionWith = (text: string) =>
  `${fs.readFileSync(path.join(FIXTURE, 'src', SECTION), 'utf8')}\n${text}\n`;
export const write = (dir: string, text: string) =>
  fs.writeFileSync(path.join(dir, 'src', SECTION), sectionWith(text));

let published = 0;
/** A recorded build of the files as they are now (a stand-in PDF; no TeX run). */
export function publish(
  dir: string,
  rootTex = MAIN,
  buildType: PdfBuildType = 'canonical',
  builtAt?: string,
): PdfBuildRecord {
  published += 1;
  const compileRoot = path.join(dir, path.dirname(rootTex));
  const snapshot = captureSourceSnapshot(dir, { compileRoot, rootTex: path.basename(rootTex) });
  const pdfPath = path.join(dir, 'compiled', `build-${published}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${published}\ntrailer\n<<>>\n%%EOF\n`);
  const at = builtAt ?? new Date().toISOString();
  return publishPdfBuild(dir, SYSTEM, {
    rootTex: path.basename(rootTex),
    buildType,
    compiledAt: at,
    publishedAt: at,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: path.dirname(rootTex),
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath,
  });
}

export const storeFile = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);
export const manifestOf = (dir: string, snapshotId: string) =>
  storeFile(dir, 'snapshots', snapshotId, 'manifest.json');

/** The version opens, and every file it holds can be put back. */
export function expectRestorable(dir: string, snapshotId: string, text: string): void {
  expect(getSourceSnapshot(dir, snapshotId)).not.toBeNull();
  const target = tempDir();
  const { restored, unreadable } = restoreSnapshotFiles(dir, snapshotId, target);
  expect(unreadable).toEqual([]);
  expect(restored).toContain('figures/main/diagram.png');
  expect(fs.readFileSync(path.join(target, SECTION), 'utf8')).toBe(sectionWith(text));
}
