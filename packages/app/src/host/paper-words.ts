/**
 * The words of the paper in this window, for dictation: gathered by core from the document the
 * person is in, read without blocking the host. No model and no agent has a part in it.
 */
import * as path from 'node:path';
import {
  buildTexGraph,
  findRootTexForFile,
  isContained,
  paperWords,
  parseBibtexEntries,
  toPosix,
  writtenWords,
} from '@palimtex/core';
import type { DictationPlace } from '../shared/dictation.js';
import { closeWritten } from '../speech/put-right.js';
import { folderReader, projectRootIn, stateOf } from './paper.js';
import { projectDocuments } from './setup.js';

export interface WordsHere {
  /** The person's own first, then the paper's, nearest to the place first. */
  words: string[];
  /** Those of them that are the paper's people, and those the person listed themselves. */
  people: string[];
  own: string[];
  /** Words the paper writes itself that are close to one of those: no slips. */
  written: string[];
}

/** Without a paper to read. */
export const onlyOwn = (own: readonly string[]): WordsHere => ({
  words: [...own],
  people: [],
  own: [...own],
  written: [],
});

/** The person's own words and the paper's together, unless they have more of their own. */
const WORDS_IN_ALL = 30;

export class PaperWordsReader {
  private readonly files: ReturnType<typeof folderReader>;

  constructor(private readonly folder: string) {
    this.files = folderReader(folder);
  }

  async read(own: readonly string[], place?: DictationPlace): Promise<WordsHere> {
    await this.files.revalidate();
    const inFolder = place && path.resolve(this.folder, place.file);
    // A PDF or a note is of the paper all the same: its first document's words.
    const first = async () => {
      const [document] = (await projectDocuments(this.folder, this.files)).documents;
      return document && path.join(this.folder, ...document.path.split('/'));
    };
    const file =
      inFolder && /\.tex$/i.test(inFolder) && isContained(this.folder, inFolder)
        ? inFolder
        : await first();
    if (!file) return onlyOwn(own);
    const projectRoot = projectRootIn(this.folder, file);
    const state = await stateOf(projectRoot);
    const people = [...state.comments.values()]
      .flatMap(({ author, replies }) => [author, ...replies.map((reply) => reply.actor)])
      .flatMap(({ kind, name }) => (kind === 'human' ? [name] : []));
    return this.files.runText((readText) => {
      const root = findRootTexForFile(projectRoot, file, readText);
      const rootTex = root?.relPath ?? toPosix(path.relative(projectRoot, file));
      const read = (relPath: string) => readText(path.join(projectRoot, ...relPath.split('/')));
      const graph = buildTexGraph(projectRoot, rootTex, readText);
      const asked = {
        files: graph.files.map(({ relPath }) => ({ relPath, text: read(relPath) })),
        bibEntries: graph.bibFiles.flatMap((bib) => parseBibtexEntries(read(bib), bib)),
      };
      const near =
        file === inFolder
          ? { relPath: toPosix(path.relative(projectRoot, file)), offset: place?.offset }
          : undefined;
      const limit = Math.max(0, WORDS_IN_ALL - own.length);
      const ofPaper = paperWords({ ...asked, people: [...new Set(people)], near, limit });
      const terms = new Set(ofPaper.flatMap(({ word, isName }) => (isName ? [] : [word])));
      const words = {
        words: [...new Set([...own, ...ofPaper.map(({ word }) => word)])],
        people: ofPaper.flatMap(({ word, isName }) => (isName ? [word] : [])),
        // One the paper declares as a term is no name, whatever it looks like.
        own: own.filter((word) => !terms.has(word)),
      };
      return { ...words, written: closeWritten({ ...words, written: writtenWords(asked) }) };
    });
  }
}
