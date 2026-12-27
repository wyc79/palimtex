/**
 * A text kept of one file (core's `keptFile`), opened from Compare with: read beside the file as it
 * is now, and, before it takes the file's place, the file's own text kept the same way. The page
 * then puts it in as the person's own change (../workbench/kept-text.ts), saved as any other.
 */
import * as path from 'node:path';
import {
  type KeptText,
  type KeptTextFrom,
  decodePaperText,
  findKeptText,
  localClock,
  toPosix,
} from '@palimtex/core';
import type { KeptBeforePutBack, KeptTextDto, KeptTextParams } from '../shared/protocol.js';
import { keepOtherText } from './other-text.js';
import { projectRootIn } from './paper.js';
import {
  type DocumentRegistry,
  type TextDocumentImpl,
  detectEol,
  inLines,
  languageIdFor,
  onlyShown,
} from './vscode/documents.js';
import { bytesOf, hasMark, isExact, isMissing, readTextFile } from './vscode/text-file.js';
import { Uri } from './vscode/types.js';

/** Whose text it is, in words; on another computer with whose that is, when that is known. */
const WHOSE: Record<KeptTextFrom, (kept: KeptText) => string> = {
  typed: (kept) => `what was typed ${whereKept(kept) ?? 'here'} and not saved,`,
  'other-program': (kept) =>
    `what another program wrote in it${kept.isElsewhere ? ` ${whereKept(kept)}` : ''},`,
  replaced: ({ by, isElsewhere }) =>
    by
      ? `what it had before ${by} put a kept text back,`
      : `what it had before a kept text was put back${isElsewhere ? ' on another computer' : ''},`,
  'before-accept': () =>
    'what it had before an accept that PalimTeX could not tell whether to undo, kept',
  'with-accept': () =>
    'what it had when PalimTeX could not tell whether to undo an accept in it, kept',
  // Not opened here as a rule: a picture is no text (`isKeptFile`).
  'replaced-file': () => 'what it was before another file took its place, kept',
};

const whereKept = ({ by, isElsewhere }: KeptText): string | undefined =>
  isElsewhere && (by ? `on ${by}’s computer` : 'on another computer');

/** What a kept text is, said above it: of which file, whose, from when, and that it is no file. */
function whatItIs(kept: KeptText): string {
  const { file, from, keptAt } = kept;
  const { date, hours, minutes } = localClock(new Date(keptAt));
  const whose = from ? `: ${WHOSE[from](kept)}` : ', kept';
  return `This is a kept text of ${path.basename(file)}${whose} on ${date} at ${hours}:${minutes}. It is not the file itself and can only be read and copied.`;
}

/** The lines of a text as the page counts them. */
const linesOf = (raw: string): string[] => inLines(raw).split('\n');

const noFile = (name: string) =>
  `There is no ${name} in the paper now, so this text cannot be put back. To use it, copy it into a new file.`;

export class KeptTexts {
  constructor(
    private readonly folder: string,
    private readonly documents: DocumentRegistry,
  ) {}

  async read(of: KeptTextParams): Promise<KeptTextDto> {
    const { kept, absFile, name, raw, isWhole } = this.find(of);
    const { now, whyNot } = await this.fileNow(absFile, name);
    const whyNotBack = isWhole ? whyNot : notWhole(name);
    return {
      file: toPosix(path.relative(this.folder, absFile)),
      name: kept.name,
      text: {
        version: 0,
        lines: linesOf(raw),
        eol: detectEol(raw),
        dirty: false,
        languageId: languageIdFor(absFile),
        whyReadOnly: whatItIs(kept),
      },
      ...(now ? { now } : {}),
      ...(whyNotBack ? { whyNot: whyNotBack } : {}),
    };
  }

  /** Keep the text the file has here, saved or not, for the kept one to take its place. */
  async makeRoom(of: KeptTextParams): Promise<KeptBeforePutBack> {
    const { kept, absFile, name, raw, isWhole } = this.find(of);
    if (!isWhole) return { whyNot: notWhole(name) };
    let doc: TextDocumentImpl;
    try {
      doc = await this.documents.open(Uri.file(absFile));
    } catch (error) {
      if (isMissing(error)) return { whyNot: noFile(name) };
      throw error;
    }
    this.documents.retain(doc);
    try {
      return await this.keepFirst(doc, kept.name, raw);
    } finally {
      this.documents.release(doc);
    }
  }

  private async keepFirst(
    doc: TextDocumentImpl,
    keptName: string,
    raw: string,
  ): Promise<KeptBeforePutBack> {
    const name = path.basename(doc.fileName);
    // What another program has written meanwhile is what makes room, where nothing is unsaved.
    await this.documents.reloadIfChanged(doc);
    if (doc.whyReadOnly) return { whyNot: doc.whyReadOnly };
    if (doc.cmText.toString() === inLines(raw)) return { whyNot: `${name} has this text already.` };
    for (let last: string | undefined; last !== doc.getText();) {
      last = doc.getText();
      const bytes = bytesOf(last, hasMark(doc.file));
      const note = `Put in its place: ${keptName}`;
      const isKept = await keepOtherText(
        doc.fileName,
        this.folder,
        bytes,
        'replaced',
        new Date(),
        note,
      ).catch(() => undefined);
      if (!isKept) {
        return {
          whyNot:
            `${name} was not changed: the text it has now would be lost, as it could not be kept first. ` +
            (isKept === undefined
              ? 'Try again in a moment.'
              : `No document of the paper reads ${name} now. To use the kept text, copy it from here.`),
        };
      }
    }
    return { before: doc.cmText.toJSON(), after: linesOf(raw) };
  }

  private find({ document, id }: KeptTextParams) {
    const root = projectRootIn(this.folder, path.join(this.folder, ...document.split('/')));
    const { bytes, ...kept } = findKeptText(root, { kind: 'system', name: 'palimtex' }, id);
    const { text, exact } = decodePaperText(bytes);
    const absFile = path.join(root, ...kept.file.split('/'));
    return { kept, absFile, name: path.basename(absFile), raw: text, isWhole: exact };
  }

  /** The file's lines as they are here, and why they cannot be changed. */
  private async fileNow(
    absFile: string,
    name: string,
  ): Promise<{ now?: string[]; whyNot?: string }> {
    const doc = this.documents.get(Uri.file(absFile));
    if (doc) {
      return {
        now: doc.cmText.toJSON(),
        ...(doc.whyReadOnly ? { whyNot: doc.whyReadOnly } : {}),
      };
    }
    try {
      const file = await readTextFile(absFile);
      return { now: linesOf(file.raw), ...(isExact(file) ? {} : { whyNot: onlyShown(absFile) }) };
    } catch (error) {
      return { whyNot: isMissing(error) ? noFile(name) : `${name} cannot be read just now.` };
    }
  }
}

const notWhole = (name: string) =>
  `This text cannot be put back: it was not saved as UTF-8, the form PalimTeX writes, so its accented letters show as \uFFFD. ${name} stays as it is.`;
