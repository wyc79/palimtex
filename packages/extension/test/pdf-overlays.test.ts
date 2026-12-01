import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  renderPdf,
} from '@palimtex/core';
import { resolvePdfOverlaysForState } from '../src/pdf-overlays.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Extension PDF overlay resolution (T3.3/T3.4)', () => {
  it('resolves source comments, pdf_only comments, and pending revisions onto PDF pages via SyncTeX', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);

    const introRel = 'sections/introduction.tex';
    const introText = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = introText.indexOf('reconciling direct prose authoring');
    expect(idx).toBeGreaterThan(-1);

    createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Source-anchored comment',
        anchor: { relPath: introRel, from: idx, to: idx + 18 },
      },
    );
    createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Figure region PDF-only comment',
        anchor: {
          kind: 'pdf_only',
          pdf: { page: 1, rects: [{ x: 80, y: 400, w: 180, h: 90 }] },
        },
      },
    );
    const repIdx = introText.indexOf('explicit human approval');
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'agent' },
      {
        batchName: 'Clarify approval',
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [
              makeOp(introText, introRel, repIdx, repIdx + 23, 'direct human approval', 'replace'),
            ],
            explanation: 'Use direct human approval',
          },
        ],
      },
    );

    const rendered = renderPdf(dir, {
      mode: 'proposed',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(rendered.ok).toBe(true);

    const state = readCurrentState(dir);
    const overlays = resolvePdfOverlaysForState({
      projectRoot: dir,
      compileRoot: rendered.compileRoot,
      shadowDir: rendered.shadowDir,
      pdfPath: rendered.pdfPath,
      synctexPath: rendered.synctexPath,
      pdfBuildHash: rendered.pdfBuildHash,
      state,
    });

    expect(overlays.some((o) => o.id === 'C001' && o.kind === 'comment' && o.page === 1)).toBe(
      true,
    );
    expect(
      overlays.some(
        (o) =>
          o.id === 'C002' && o.kind === 'comment' && o.anchorStatus === 'pdf_only' && o.page === 1,
      ),
    ).toBe(true);
    expect(overlays.some((o) => o.id === 'REV-001' && o.kind === 'revision' && o.page === 1)).toBe(
      true,
    );
    // Line boxes from SyncTeX are approximate and carry the quoted words, so PDF View can
    // clip them to part of a sentence (#6); stored PDF selections stay exact.
    expect(overlays.find((o) => o.id === 'C001')).toMatchObject({
      approximate: true,
      quote: introText.slice(idx, idx + 18),
    });
    expect(overlays.find((o) => o.id === 'REV-001')).toMatchObject({
      approximate: true,
      quote: 'explicit human approval',
    });
    expect(overlays.find((o) => o.id === 'C002')?.approximate).toBeUndefined();

    // Redline mode keeps PDF-only coordinates while never running canonical SyncTeX lookups
    const redlineOverlays = resolvePdfOverlaysForState({
      projectRoot: dir,
      pdfPath: rendered.pdfPath,
      isRedline: true,
      state,
    });
    expect(redlineOverlays.some((o) => o.id === 'REV-001')).toBe(false);
    expect(redlineOverlays.some((o) => o.id === 'C002')).toBe(true);
  }, 45_000);
});
