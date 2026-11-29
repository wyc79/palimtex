import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type PalimtexEvent,
  checkUnsavedBuffers,
  initProject,
  makeOp,
  transact,
} from '@palimtex/core';
import { EditorBufferRegistry } from '../src/buffer-sync.js';
import { EventLogTailer } from '../src/event-watcher.js';
import { buildManuscriptOutline } from '../src/outline.js';
import { sourceOpsToLineColEdits } from '../src/workspace-bridge.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ext-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extension host pure core helpers (T2.1)', () => {
  it('syncs dirty TextDocument buffers into editor-buffers.json compatible with checkUnsavedBuffers', () => {
    const dir = copyBasicPaper();
    const registry = new EditorBufferRegistry(dir);
    const introRel = 'sections/introduction.tex';

    registry.markDirty(introRel, 'unsaved edits');
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: true,
      dirtyPaths: [introRel],
    });

    registry.markClean(introRel, 'saved content');
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: false,
      dirtyPaths: [],
    });

    registry.markDirty(introRel, 'dirty again');
    registry.clearAll();
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: false,
      dirtyPaths: [],
    });
  });

  it('tails newly appended external events incrementally via EventLogTailer', async () => {
    const dir = copyBasicPaper();
    const seen: PalimtexEvent[] = [];

    const tailer = new EventLogTailer(
      dir,
      (newEvents) => {
        seen.push(...newEvents);
      },
      20,
    );
    const initial = tailer.start();
    expect(initial.initialized).toBe(false);

    transact(dir, { kind: 'agent', name: 'cli' }, () => [
      { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
      { type: 'round.started', payload: { roundId: 'R001', name: 'External Round' } },
    ]);

    await new Promise((resolve) => setTimeout(resolve, 120));
    tailer.poll();
    tailer.dispose();

    expect(seen.map((e) => e.type)).toEqual(['project.initialized', 'round.started']);
  });

  it('builds ordered manuscript outline across main.tex and all 6 sections', () => {
    const dir = copyBasicPaper();
    const outline = buildManuscriptOutline(dir);
    expect(outline.map((f) => f.relPath)).toEqual([
      'main.tex',
      'sections/introduction.tex',
      'sections/related.tex',
      'sections/methods.tex',
      'sections/results.tex',
      'sections/discussion.tex',
      'sections/conclusion.tex',
    ]);
    expect(outline[1]?.headings[0]?.title).toBe('Introduction');
    expect(outline[3]?.headings[0]?.title).toBe('Methodology');
  });

  it('maps multi-line UTF-16 SourceOps into descending VS Code line/col edits', () => {
    const text = 'line zero\nline one target\nline two second\n';
    const idx1 = text.indexOf('target');
    const idx2 = text.indexOf('second');
    const op1 = makeOp(text, 'a.tex', idx1, idx1 + 6, 'goal', 'replace');
    const op2 = makeOp(text, 'a.tex', idx2, idx2 + 6, '2nd', 'replace');

    const edits = sourceOpsToLineColEdits(text, [op1, op2]);
    expect(edits).toEqual([
      { startLine: 2, startChar: 9, endLine: 2, endChar: 15, newText: '2nd' },
      { startLine: 1, startChar: 9, endLine: 1, endChar: 15, newText: 'goal' },
    ]);
  });
});
