import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  anchorPdfSelectionToSource,
  createComment,
  describeAnchorLocation,
  initProject,
  picturesOnPdfPage,
  picturesUnderComment,
  proposeRevisions,
  readCurrentState,
  renderPdf,
  stageAsset,
  type Comment,
  type PdfRect,
} from '@palimtex/core';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/design-brief', import.meta.url));
const person = { kind: 'human', name: 'Ana' } as const;

/** A brief built once: the tests only add comments to it, but for the one that edits the text. */
let dir: string;
let build: ReturnType<typeof renderPdf>;
let source: string;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pictures-')));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: 'main.tex' });
  build = renderPdf(dir, { mode: 'canonical' });
  if (!build.ok) throw new Error('The brief did not build.');
  source = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
}, 120_000);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const picturesOn = (page: number) => picturesOnPdfPage(fs.readFileSync(build.pdfPath!), page);
const lineOf = (words: string) => source.slice(0, source.indexOf(words)).split('\n').length;

/** Where in a picture's place on the page: 0,0 its top left corner, 1,1 its bottom right. */
const within = (rect: PdfRect, across: number, down: number) => ({
  x: rect.x + rect.w * across,
  y: rect.y + rect.h * down,
});

/** A comment as PDF View makes it: a click on a spot, or a box dragged over part of a figure. */
function commentAt(
  page: number,
  at: { x: number; y: number },
  box?: { w: number; h: number },
): Comment {
  const { anchor } = anchorPdfSelectionToSource({
    projectRoot: dir,
    pdfPath: build.pdfPath!,
    synctexPath: build.synctexPath,
    page,
    rects: [box ? { ...at, ...box } : { x: at.x - 6, y: at.y - 6, w: 12, h: 12 }],
    ...(box ? { isRegionSelection: true } : { isPointSelection: true, point: at }),
    buildId: build.buildId,
    sourceSnapshotId: build.sourceSnapshotId,
    nearbyText: 'words near it',
  });
  return createComment(dir, person, {
    body: 'What are these?',
    anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
  });
}

const under = (comment: Comment) =>
  picturesUnderComment(dir, comment.anchor, readCurrentState(dir));
const anchored = (comment: Comment) => {
  const { source: at } = describeAnchorLocation(comment.anchor);
  return at && source.slice(at.from, at.to);
};

describe('KF-D70 "I’m not sure which figure or cells you mean"', () => {
  it('finds the pictures on a page, with their place on it', async () => {
    const [grid, ...cups] = await picturesOn(2);
    expect(grid!.w / grid!.h).toBeCloseTo(3, 1);
    expect(cups).toHaveLength(4);
    expect(cups.map(({ w, h }) => Number((w / h).toFixed(2)))).toEqual([0.75, 1.67, 0.75, 1.67]);
  });

  it('original: a click on a picture outside any figure says which it is, and where on it', async () => {
    const [grid] = await picturesOn(2);
    const comment = commentAt(2, within(grid!, 0.8, 0.25));
    expect(await under(comment)).toEqual([
      {
        image: 'figures/stage-grid.png',
        relPath: 'main.tex',
        line: lineOf('{stage-grid}'),
        part: { left: 80, right: 80, top: 25, bottom: 25 },
      },
    ]);
  });

  it('v1: the comment is on that picture in the source too, so it shows in the document', async () => {
    const [grid] = await picturesOn(2);
    const onGrid = commentAt(2, within(grid!, 0.5, 0.5));
    expect(anchored(onGrid)).toBe('\\includegraphics[width=0.72\\textwidth]{stage-grid}');
    expect(describeAnchorLocation(onGrid.anchor)).toMatchObject({
      reliability: 'mapped',
      confidence: 0.9,
    });
    const [kettle] = await picturesOn(1);
    const inColumns = commentAt(1, within(kettle!, 0.5, 0.5));
    expect(anchored(inColumns)).toBe('\\includegraphics[width=\\columnwidth]{kettle-body}');
  });

  it('v2: a box over part of a picture says which part', async () => {
    const [grid] = await picturesOn(2);
    const comment = commentAt(2, within(grid!, 0.4, 0.1), { w: grid!.w * 0.2, h: grid!.h * 0.5 });
    expect(await under(comment)).toMatchObject([
      { image: 'figures/stage-grid.png', part: { left: 40, right: 60, top: 10, bottom: 60 } },
    ]);
    expect(anchored(comment)).toContain('{stage-grid}');
  });

  it('v3: of pictures side by side it is the one clicked; the source has the row, not a guess', async () => {
    const [, ...cups] = await picturesOn(2);
    for (const [index, cup] of cups.entries()) {
      const comment = commentAt(2, within(cup, 0.5, 0.5));
      expect(await under(comment)).toMatchObject([
        {
          image: `figures/ref/cup-${(index % 2) + 1}.png`,
          line: lineOf('{ref/cup-1}') + index,
        },
      ]);
      expect(anchored(comment)).toContain('{ref/cup-1}\\hfill');
      expect(anchored(comment)).toContain('{ref/cup-2}');
    }
  });

  it('v4: a comment on words, beside a picture or not, is on no picture', async () => {
    const [, cup] = await picturesOn(2);
    const onCaption = commentAt(2, { x: cup!.x + 60, y: cup!.y + cup!.h + 12 });
    expect(await under(onCaption)).toEqual([]);
    expect(await under(commentAt(1, { x: 200, y: 300 }))).toEqual([]);
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      pdfPath: build.pdfPath!,
      synctexPath: build.synctexPath,
      page: 1,
      rects: [{ x: 100, y: 290, w: 60, h: 10 }],
      selectedText: 'Most kettles hurry',
    });
    expect(await picturesUnderComment(dir, { ...anchor, anchorId: 'ANC-1' })).toEqual([]);
  });

  it('v5: a comment made before, kept only as a place in the PDF, is told the same', async () => {
    const [grid] = await picturesOn(2);
    const made = commentAt(2, within(grid!, 0.1, 0.5));
    const { pdf } = made.anchor.historical;
    const older: Comment['anchor'] = {
      anchorId: made.anchor.anchorId,
      kind: 'pdf_only',
      historical: { pdf: { ...pdf!, mappingConfidence: 0 } },
      current: { status: 'pdf_only', confidence: 0, pdf: made.anchor.current.pdf },
    };
    expect(await picturesUnderComment(dir, older)).toMatchObject([
      { image: 'figures/stage-grid.png', part: { left: 10, top: 50 } },
    ]);
  });

  it('v6: the paper went on since: the line is where the picture is now', async () => {
    const [grid] = await picturesOn(2);
    const comment = commentAt(2, within(grid!, 0.5, 0.5));
    const file = path.join(dir, 'main.tex');
    try {
      fs.writeFileSync(file, source.replace('\\section{Details}', '\n\n\n\\section{Details}'));
      expect(await under(comment)).toMatchObject([{ line: lineOf('{stage-grid}') + 3 }]);
      fs.writeFileSync(file, source.replace('{stage-grid}', '{kettle-body}'));
      const [gone] = await under(comment);
      expect(gone).toMatchObject({ image: 'figures/stage-grid.png', relPath: 'main.tex' });
      expect(gone).not.toHaveProperty('line');
    } finally {
      fs.writeFileSync(file, source);
    }
  });

  it('v7: the PDF it was made on is gone: nothing is guessed', async () => {
    const [grid] = await picturesOn(2);
    const comment = commentAt(2, within(grid!, 0.5, 0.5));
    const pdf = comment.anchor.historical.pdf!;
    const lost = {
      ...comment.anchor,
      historical: {
        ...comment.anchor.historical,
        pdf: { ...pdf, buildId: 'BUILD-999', pdfRelPath: 'gone.pdf' },
      },
    };
    expect(await picturesUnderComment(dir, lost)).toEqual([]);
  });

  it('v8: an agent reading the request or the comment is told', async () => {
    const [grid] = await picturesOn(2);
    const comment = commentAt(2, within(grid!, 0.8, 0.25));
    const cli = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
    const run = (...args: string[]) =>
      (
        JSON.parse(
          execFileSync(process.execPath, [cli, `--project=${dir}`, ...args], { encoding: 'utf8' }),
        ) as { data: Record<string, unknown> }
      ).data;
    const picture = {
      image: 'figures/stage-grid.png',
      file: 'main.tex',
      line: lineOf('{stage-grid}'),
      where: '80% across from its left edge, 25% down from its top',
    };
    expect(run('comments', 'thread', comment.commentId)).toMatchObject({ picture });
  });
});

describe('KF-D103 "in the proposed version, I should be able to see the changed image, right?"', () => {
  it('v8: a suggested picture shows in the Proposed PDF while it waits; the Original keeps the old one', async () => {
    const paper = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pictures-')));
    try {
      fs.cpSync(FIXTURE, paper, { recursive: true });
      initProject(paper, { rootTex: 'main.tex' });
      // The fixture's grid is three times as wide as high; the tall kettle takes its place.
      const drawn = path.join(paper, 'figures', 'kettle-body.png');
      const author = { kind: 'agent', name: 'PalimTeX agent' } as const;
      proposeRevisions(paper, author, {
        batchName: 'Draw the grid again',
        origin: 'agent_structured',
        revisions: [
          {
            commentIds: [],
            explanation: 'Made by build.sh.',
            assetOps: [stageAsset(paper, drawn, 'figures/stage-grid.png', 'replace_asset')],
          },
        ],
      });
      const shape = async (mode: 'canonical' | 'redline') => {
        const { pdfPath } = renderPdf(paper, { mode });
        const bytes = fs.readFileSync(pdfPath!);
        const shapes: number[] = [];
        for (const page of [2, 3])
          for (const { w, h } of await picturesOnPdfPage(bytes, page).catch(() => []))
            if (w > 150) shapes.push(Number((w / h).toFixed(1)));
        return shapes;
      };
      expect(await shape('canonical')).toEqual([3]);
      expect(await shape('redline')).toEqual([0.5]);
    } finally {
      fs.rmSync(paper, { recursive: true, force: true });
    }
  }, 120_000);
});
