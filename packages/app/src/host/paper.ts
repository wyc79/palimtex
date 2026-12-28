/**
 * The paper as the window's left side lists it: each document of the folder with its title, its
 * contents in reading order, its figures, bibliography files and stored versions, and what waits
 * for review in each section. Everything comes from core; project files
 * are read without blocking the host (a cloud-synced file that does not download reads as empty).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AsyncProjectFileReader,
  anchorSpan,
  buildTexGraph,
  createInitialState,
  documentContents,
  documentTitle,
  findIncludeGraphics,
  findProjectRoot,
  groupByContents,
  hasProjectConfig,
  historyReader,
  isActiveRevision,
  isActionableComment,
  listCheckpoints,
  listKeptTexts,
  listDailyTextVersions,
  localDateKey,
  parseBibtexEntries,
  parseGraphicsPaths,
  readCurrentState,
  scanRootCandidates,
  stripCommentsFromText,
  texFileSuggestion,
  toPosix,
  type ContentsEntry,
  type ProjectedState,
  type RootCandidate,
} from '@palimtex/core';
import type {
  PaperDocumentDto,
  PaperDto,
  PaperFigureDto,
  PaperPlaceDto,
  PaperVersionDto,
  ProjectDocumentsDto,
} from '../shared/protocol.js';

/** As long as the extension's views wait for a file that does not download. */
const FILE_STALL_MS = 5000;
const GRAPHIC_EXTENSIONS = ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg'];
/** Daily versions offered beside the checkpoints; older ones are behind "Earlier version…". */
const DAYS_LISTED = 5;

type ReadText = (absFile: string) => string;

/** A folder's files read without blocking the host, kept until they change. */
export function folderReader(folder: string): AsyncProjectFileReader {
  return new AsyncProjectFileReader(folder, FILE_STALL_MS, { unavailable: 'empty' });
}

/**
 * The documents the left side lists of a folder, among its .tex files `tex`: not copies, drawings
 * or a second paper beside the one it takes for the main one.
 */
export async function listedDocuments(
  folder: string,
  tex: readonly string[],
  files: AsyncProjectFileReader,
): Promise<RootCandidate[]> {
  await files.prefetch(tex.map((file) => path.join(folder, file)));
  const candidates = await files.runText((readText) => scanRootCandidates(folder, readText));
  return candidates.filter((c) => c.suggestedRole !== 'ignore' || c.reason === 'other document');
}

/** The PalimTeX project of a file in the folder opened: the outermost one inside that is set up. */
export const projectRootIn = (folder: string, file: string): string =>
  findProjectRoot(path.dirname(file), folder) ?? folder;

/** Lists the folder's papers, keeping what it read until a file changes. */
export class PaperReader {
  readonly files: AsyncProjectFileReader;

  constructor(readonly folder: string) {
    this.files = folderReader(folder);
  }

  /** The paper, for the documents found in the folder (`projectDocuments` through `files`). */
  async read(found: ProjectDocumentsDto): Promise<PaperDto> {
    const documents: PaperDocumentDto[] = [];
    let setUp = false;
    const states = new Map<string, ProjectedState>();
    for (const document of found.documents) {
      const absRoot = path.join(this.folder, ...document.path.split('/'));
      const projectRoot = this.projectRootOf(absRoot);
      setUp ||= hasProjectConfig(projectRoot);
      let state = states.get(projectRoot);
      if (!state) {
        state = await stateOf(projectRoot);
        states.set(projectRoot, state);
      }
      documents.push(await this.document(document, absRoot, projectRoot, state));
    }
    const { texFiles, notes, notesFolder } = found;
    const unused = documents.length > 0 ? await this.unused(texFiles, documents, states) : [];
    return { documents, texFiles, unused, notes, notesFolder, setUp };
  }

  /** The .tex files no document reads; a document of its own (a drawing, a letter) is none. */
  private async unused(
    texFiles: readonly string[],
    documents: readonly PaperDocumentDto[],
    states: ReadonlyMap<string, ProjectedState>,
  ): Promise<PaperDto['unused']> {
    const read = new Set(documents.flatMap((document) => document.files));
    const inFolder = (file: string) => path.join(this.folder, ...file.split('/'));
    const left = await this.files.runText((readText) =>
      texFiles.filter(
        (file) =>
          !read.has(file) &&
          !/\\document(?:class|style)\b/.test(stripCommentsFromText(readText(inFolder(file)))),
      ),
    );
    return left.map((file) => {
      const suggested = documents
        .map((document) => {
          const projectRoot = this.projectRootOf(inFolder(document.path));
          const [rootTex, texFile] = [document.path, file].map((relPath) =>
            toPosix(path.relative(projectRoot, inFolder(relPath))),
          );
          return texFileSuggestion(states.get(projectRoot)!, rootTex!, texFile!);
        })
        .find(Boolean);
      return { file, ...(suggested ? { suggested } : {}) };
    });
  }

  private projectRootOf(absRootTex: string): string {
    return projectRootIn(this.folder, absRootTex);
  }

  private async document(
    { path: docPath, role }: ProjectDocumentsDto['documents'][number],
    absRoot: string,
    projectRoot: string,
    state: ProjectedState,
  ): Promise<PaperDocumentDto> {
    const rootTex = toPosix(path.relative(projectRoot, absRoot));
    const inFolder = (relPath: string) =>
      toPosix(path.relative(this.folder, path.join(projectRoot, ...relPath.split('/'))));
    const marks = reviewMarks(state);
    const read = await this.files.runText((readText) => {
      const graph = buildTexGraph(projectRoot, rootTex, readText);
      const files = graph.files.map((file) => file.relPath);
      return {
        title: documentTitle(
          files.map((relPath) => readText(path.join(projectRoot, ...relPath.split('/')))),
        ),
        contents: paperContents(documentContents(projectRoot, rootTex, readText), marks, inFolder),
        files: files.map(inFolder),
        figures: figuresOf(projectRoot, path.dirname(absRoot), files, readText, inFolder),
        bibliographies: bibliographiesOf(projectRoot, graph.bibFiles, readText, inFolder),
      };
    });
    const pdf = latestPdf(projectRoot, rootTex, state);
    return {
      path: docPath,
      role,
      ...read,
      versions: versionsOf(projectRoot, rootTex),
      ...(pdf ? { pdf: inFolder(pdf) } : {}),
    };
  }
}

/** The project's comments and suggestions; none while its history cannot be read. */
export async function stateOf(projectRoot: string): Promise<ProjectedState> {
  try {
    return readCurrentState(projectRoot, await historyReader(projectRoot).later());
  } catch {
    return createInitialState();
  }
}

export interface ReviewMark {
  kind: 'suggestion' | 'comment';
  at: number;
}

/** Where something waits for a person, per project file: open comments, undecided suggestions. */
function reviewMarks(state: ProjectedState): Map<string, ReviewMark[]> {
  const marks = new Map<string, ReviewMark[]>();
  const add = (relPath: string | undefined, kind: ReviewMark['kind'], at: number | undefined) => {
    // On no words of a file: on a PDF's page, or about the paper as a whole.
    if (!relPath || at === undefined) return;
    const list = marks.get(relPath) ?? [];
    list.push({ kind, at });
    marks.set(relPath, list);
  };
  for (const comment of state.comments.values()) {
    if (!isActionableComment(comment)) continue;
    const { relPath, from } = anchorSpan(comment.anchor);
    add(relPath, 'comment', from);
  }
  for (const revision of state.revisions.values()) {
    const op = revision.sourceOps[0];
    if (isActiveRevision(revision) && op) add(op.relPath, 'suggestion', op.from);
  }
  return marks;
}

/** The contents as listed, each mark counted in the entry it falls in. */
export function paperContents(
  entries: readonly ContentsEntry[],
  marks: ReadonlyMap<string, readonly ReviewMark[]>,
  inFolder: (relPath: string) => string = (relPath) => relPath,
): PaperPlaceDto[] {
  const levels = entries.filter((entry) => entry.kind === 'heading').map((entry) => entry.level);
  const outermost = Math.min(...levels);
  const places = entries.map((entry): PaperPlaceDto => ({
    kind: entry.kind,
    title: entry.title,
    level: entry.kind === 'front' ? 0 : Math.max(0, entry.level - outermost),
    file: inFolder(entry.relPath),
    from: entry.from,
    to: entry.to,
    suggestions: 0,
    comments: 0,
  }));
  const placed = groupByContents(
    entries,
    [...marks].flatMap(([relPath, inFile]) => inFile.map((mark) => ({ ...mark, relPath }))),
  );
  placed.forEach((inEntry, index) => {
    places[index]!.suggestions = inEntry.filter((mark) => mark.kind === 'suggestion').length;
    places[index]!.comments = inEntry.filter((mark) => mark.kind === 'comment').length;
  });
  return places;
}

/** The document's images in the order it shows them, each once, with the file where it is. */
function figuresOf(
  projectRoot: string,
  compileRoot: string,
  files: readonly string[],
  readText: ReadText,
  inFolder: (relPath: string) => string,
): PaperFigureDto[] {
  const texts = files.map((relPath) => ({
    relPath,
    text: readText(path.join(projectRoot, ...relPath.split('/'))),
  }));
  const folders = ['', ...texts.flatMap(({ text }) => parseGraphicsPaths(text))];
  const figures = new Map<string, PaperFigureDto>();
  for (const { relPath, text } of texts) {
    for (const include of findIncludeGraphics(text)) {
      if (figures.has(include.path)) continue;
      const file = imageFile(compileRoot, folders, include.path);
      const image = file ? toPosix(path.relative(projectRoot, file)) : undefined;
      figures.set(include.path, {
        name: path.posix.basename(image ?? include.path),
        file: inFolder(relPath),
        from: include.from,
        to: include.to,
        ...(image && !image.startsWith('..') ? { image: inFolder(image) } : {}),
      });
    }
  }
  return [...figures.values()];
}

function imageFile(
  compileRoot: string,
  folders: readonly string[],
  target: string,
): string | undefined {
  for (const folder of folders) {
    for (const extension of GRAPHIC_EXTENSIONS) {
      const candidate = path.resolve(compileRoot, folder, `${target}${extension}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not this one.
      }
    }
  }
  return undefined;
}

function bibliographiesOf(
  projectRoot: string,
  bibFiles: readonly string[],
  readText: ReadText,
  inFolder: (relPath: string) => string,
): PaperDocumentDto['bibliographies'] {
  return bibFiles.flatMap((relPath) => {
    const absFile = path.join(projectRoot, ...relPath.split('/'));
    if (!fs.existsSync(absFile)) return [];
    return [
      { path: inFolder(relPath), entries: parseBibtexEntries(readText(absFile), relPath).length },
    ];
  });
}

/** The newest PDF built of the document that is still there. */
function latestPdf(
  projectRoot: string,
  rootTex: string,
  state: ProjectedState,
): string | undefined {
  return [...state.pdfBuilds.values()]
    .filter((build) => (build.projectRootTex ?? build.rootTex) === rootTex)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
    .map((build) => build.artifacts.pdfRelPath)
    .find((relPath) => relPath && fs.existsSync(path.join(projectRoot, ...relPath.split('/'))));
}

/** What the document can be compared with: its checkpoints, then its latest earlier days. */
function versionsOf(projectRoot: string, rootTex: string): PaperVersionDto[] {
  if (!hasProjectConfig(projectRoot)) return [];
  try {
    const today = localDateKey(new Date());
    const checkpoints = listCheckpoints(projectRoot, { rootTex });
    const kept = checkpoints.some(({ keptFile }) => keptFile) ? listKeptTexts(projectRoot) : [];
    // Whose, where it was kept on another computer: “typed here” in its name is there.
    const others = new Map(
      kept.flatMap(({ id, by, isElsewhere }) =>
        isElsewhere ? [[id, by ?? 'another computer'] as const] : [],
      ),
    );
    const files = new Set(kept.flatMap(({ id, from }) => (from === 'replaced-file' ? [id] : [])));
    return [
      ...checkpoints.map((checkpoint): PaperVersionDto => ({
        kind: 'checkpoint',
        against: checkpoint.checkpointId,
        name: checkpoint.name,
        savedAt: checkpoint.createdAt,
        ...(checkpoint.keptFile
          ? { [files.has(checkpoint.checkpointId) ? 'isKeptFile' : 'isKeptText']: true }
          : {}),
        ...(others.has(checkpoint.checkpointId)
          ? { keptBy: others.get(checkpoint.checkpointId)! }
          : {}),
      })),
      ...listDailyTextVersions(projectRoot, rootTex)
        .filter((version) => version.date !== today)
        .slice(0, DAYS_LISTED)
        .map((version): PaperVersionDto => ({
          kind: 'day',
          against: version.date,
          name: version.date,
          savedAt: version.savedAt,
        })),
    ];
  } catch {
    return [];
  }
}
