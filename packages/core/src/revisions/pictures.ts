import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor } from '../events/index.js';
import { assertNameIsFree } from '../events/naming.js';
import { ATTACHMENTS_DIR } from '../project/layout.js';
import { readFigureInfo } from '../submission/figures.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, isContained } from '../util/paths.js';
import { ReviewError } from './index.js';
import {
  type CommentPicture,
  MAX_PICTURES,
  MAX_PICTURE_BYTES,
  PICTURE_KINDS,
  PICTURE_NOT_HERE,
  type PictureKind,
  notAPicture,
  pictureFileName,
  pictureName,
  pictureNotDrawn,
  picturesIn,
  pictureTooLarge,
  pictureTooWide,
  pictureUnreadable,
  tooManyPictures,
} from './picture-rules.js';

/**
 * The files of the pictures in comments: `palimtex/attachments/<sha256>.<kind>`, one per distinct
 * content, written once and never changed or removed. A deleted comment is still in the history,
 * which can show it, so its pictures stay as well; a picture not sent yet is not here but with
 * the draft it is in ({@link PictureShelf}).
 *
 * Not the store of `../snapshots/blobs.ts`: that one belongs to stored versions, which git leaves
 * out and a cleanup removes, and its files have no ending that another program would open.
 */

/** A picture to be stored: its file's bytes, and what the file is called. */
export interface NewPicture {
  data: Uint8Array;
  name?: string;
}

/** What a picture's header says: its kind, undefined for anything else, and its size once drawn. */
function headerOf(data: Uint8Array): { kind?: PictureKind; width?: number; height?: number } {
  const { type, width, height } = readFigureInfo(
    Buffer.from(data.buffer, data.byteOffset, data.byteLength),
  );
  return { kind: PICTURE_KINDS.find((kind) => kind === type), width, height };
}

/** Enough of a file for its header, also behind a camera's notes. */
const HEADER_BYTES = 512 * 1024;

/**
 * Why a picture that is there is not drawn, in words; undefined when it can be. For one that came
 * with the paper's folder: no box of PalimTeX's has looked at it. Reads its header alone, without
 * blocking.
 */
export async function whyNotDrawn(file: string): Promise<string | undefined> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > MAX_PICTURE_BYTES) return pictureNotDrawn();
    const head = Buffer.alloc(Math.min(size, HEADER_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const header = headerOf(head.subarray(0, bytesRead));
    const canBeDrawn = header.kind && header.width && header.height && !pictureTooWide(header);
    return canBeDrawn ? undefined : pictureNotDrawn(header);
  } finally {
    await handle.close();
  }
}

/** What an entry keeps of a picture; a `ReviewError` in plain words for one that is not taken. */
export function describePicture({ data, name }: NewPicture): CommentPicture {
  const called = name === undefined ? undefined : pictureName(name);
  const tooLarge = pictureTooLarge(data.byteLength, called);
  if (tooLarge) throw new ReviewError('PICTURE_TOO_LARGE', tooLarge);
  const { kind, ...size } = headerOf(data);
  if (!kind) throw new ReviewError('NOT_A_PICTURE', notAPicture(called));
  if (!size.width || !size.height)
    throw new ReviewError('NOT_A_PICTURE', pictureUnreadable(called));
  const tooWide = pictureTooWide(size, called);
  if (tooWide) throw new ReviewError('PICTURE_TOO_LARGE', tooWide);
  return { sha256: sha256(Buffer.from(data)), kind, ...(called ? { name: called } : {}) };
}

/** Refuses, before anything is written, pictures that are not taken; gives each of them once. */
export function checkPictures(pictures: readonly NewPicture[] = []): NewPicture[] {
  const each = new Map(pictures.map((picture) => [describePicture(picture).sha256, picture]));
  if (each.size > MAX_PICTURES) throw new ReviewError('TOO_MANY_PICTURES', tooManyPictures());
  return [...each.values()];
}

/**
 * Store an entry's pictures and give what it names them by. Called while the history is held for
 * the entry, right before it is written, so that none names a picture that is not there. Nothing
 * is stored for one that will be refused, as its person's name is another computer's here: a
 * picture is never removed.
 */
export function storePictures(
  projectRoot: string,
  actor: EventActor,
  pictures: readonly NewPicture[],
): { pictures?: CommentPicture[] } {
  if (pictures.length === 0) return {};
  assertNameIsFree(projectRoot, actor);
  const shelf = pictureShelf(projectRoot);
  const kept = pictures.map((picture) => shelf.put(picture));
  return { pictures: kept };
}

/** A folder of pictures named by their content: the paper's, or one of drafts on this computer. */
export class PictureShelf {
  constructor(
    /** Absolute. */
    readonly dir: string,
    /** The folder it must really be in, whatever links say. */
    private readonly within: string = path.dirname(dir),
  ) {}

  /** Store a picture, unless it is there whole. */
  put(picture: NewPicture): CommentPicture {
    const kept = describePicture(picture);
    if (!this.isOwn()) {
      throw new ReviewError(
        'PICTURES_ELSEWHERE',
        `The picture was not saved: ${path.basename(this.within)}/${path.basename(this.dir)} leads out of the paper’s folder.`,
      );
    }
    if (!this.read(kept)) writeFileAtomicSync(this.place(kept), picture.data);
    return kept;
  }

  /** A picture's file, when it is there; only asks for it, reads nothing. */
  file(picture: CommentPicture): string | undefined {
    // Whoever wrote the entry: only a name that is one of a picture leads to a file.
    const [known] = picturesIn([picture]) ?? [];
    if (!known) return undefined;
    const file = this.place(known);
    try {
      // The file itself: a link in its place could lead anywhere.
      return fs.lstatSync(file).isFile() && this.isOwn() ? file : undefined;
    } catch {
      return undefined;
    }
  }

  /** A picture's bytes; undefined when it is not there, or is not what its name says. */
  read(picture: CommentPicture): Buffer | undefined {
    const file = this.file(picture);
    if (!file) return undefined;
    try {
      const data = fs.readFileSync(file);
      return sha256(data) === picture.sha256 ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /** The names of what lies in it. */
  names(): string[] {
    try {
      return fs.readdirSync(this.dir);
    } catch {
      return [];
    }
  }

  private place(picture: CommentPicture): string {
    return path.join(this.dir, pictureFileName(picture));
  }

  private isOwn(): boolean {
    try {
      return isContained(fs.realpathSync(this.within), fs.realpathSync(this.dir));
    } catch {
      return !fs.existsSync(this.dir);
    }
  }
}

/** The pictures of a paper's comments. */
export const pictureShelf = (projectRoot: string): PictureShelf =>
  new PictureShelf(fromProjectRel(path.resolve(projectRoot), ATTACHMENTS_DIR));

/** A picture as an address of its own, for a page that cannot load its file. */
export const pictureAddress = (data: Uint8Array, { kind }: Pick<CommentPicture, 'kind'>): string =>
  `data:image/${kind === 'jpg' ? 'jpeg' : kind};base64,${Buffer.from(data).toString('base64')}`;

/** A picture's file in the paper's folder; undefined when it is not there (yet). */
export const pictureFile = (projectRoot: string, picture: CommentPicture): string | undefined =>
  pictureShelf(projectRoot).file(picture);

/** A picture as an agent reads it: where it lies on this computer, or that it is not there. */
export type PictureForAgent = {
  /** Which of how many: `1 of 2`. */
  picture: string;
  name?: string;
} & ({ path: string } | { missing: string });

/** Pictures as an agent reads them; `pathOf` gives the path it is told, `missing` what is said else. */
export function picturesForAgent(
  pictures: readonly CommentPicture[],
  pathOf: (picture: CommentPicture) => string | undefined,
  missing = PICTURE_NOT_HERE,
): PictureForAgent[] {
  return pictures.map((picture, index) => {
    const path = pathOf(picture);
    return {
      picture: `${index + 1} of ${pictures.length}`,
      ...(picture.name ? { name: picture.name } : {}),
      ...(path ? { path } : { missing }),
    };
  });
}

/**
 * `value` with the pictures of every comment, reply and message in it as an agent reads them
 * ({@link picturesForAgent}). Returns a copy; plain objects and arrays only.
 */
export function withPictureFiles<T>(projectRoot: string, value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => withPictureFiles(projectRoot, item)) as T;
  }
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]: [string, unknown]) => {
      const pictures = key === 'pictures' ? picturesIn(item) : undefined;
      return [
        key,
        pictures
          ? picturesForAgent(pictures, (picture) => pictureFile(projectRoot, picture))
          : withPictureFiles(projectRoot, item),
      ];
    }),
  ) as T;
}
