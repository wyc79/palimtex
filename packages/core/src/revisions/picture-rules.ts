import { plural } from '../util/format.js';

/**
 * Pictures in comments, replies and what is written for the agent: which kinds and how large, what
 * is said when one is refused, and what a history entry keeps of one. Browser-safe: the boxes that
 * take pictures and the pages that show them use it; the files are kept by `pictures.ts`.
 */

/** The kinds taken, each by the ending its file gets. Never SVG: it is a document, not a picture. */
export const PICTURE_KINDS = ['png', 'jpg', 'gif', 'webp'] as const;
export type PictureKind = (typeof PICTURE_KINDS)[number];

/**
 * A picture as a history entry names it: by its content, never by a path. Its file is
 * {@link pictureFileName} in `palimtex/attachments/`.
 */
export interface CommentPicture {
  sha256: string;
  kind: PictureKind;
  /** The name of the file it was, for people; a picture pasted from the clipboard has none. */
  name?: string;
}

/** A screenshot of a page fits; a camera's photograph need not. */
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;
/**
 * A small file can be a very large picture, and drawing one takes memory by its pixels: two of the
 * largest screens side by side fit.
 */
export const MAX_PICTURE_PIXELS = 50_000_000;
/** In one comment, reply or message. */
export const MAX_PICTURES = 6;
const MAX_NAME_LENGTH = 120;

/** What a file chooser offers. */
export const PICTURE_TYPES = 'image/png,image/jpeg,image/gif,image/webp';

/** Said where a person adds a picture. Nothing is taken out of one: without its notes a photo can lie on its side. */
export const PICTURES_GO_ALONG =
  'Pictures go to co-authors with the paper, with the details a photo carries, such as where and when it was taken.';

/** The name of a picture's file, made of nothing but its content's hash and its kind. */
export const pictureFileName = ({ sha256, kind }: Pick<CommentPicture, 'sha256' | 'kind'>) =>
  `${sha256}.${kind}`;

/** The picture that a file of this name is; undefined for any name {@link pictureFileName} gives none. */
export function pictureOfFile(fileName: string): CommentPicture | undefined {
  const dot = fileName.lastIndexOf('.');
  return picturesIn([{ sha256: fileName.slice(0, dot), kind: fileName.slice(dot + 1) }])?.[0];
}

const DIGEST = /^[a-f0-9]{64}$/;

/**
 * The pictures a history entry (or a kept draft) names: only what can be one, since an entry can
 * come from anybody. Undefined when there are none, as in an entry without the field.
 */
export function picturesIn(value: unknown): CommentPicture[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pictures = value.flatMap((item: unknown): CommentPicture[] => {
    const { sha256, kind, name } = (item ?? {}) as Partial<Record<string, unknown>>;
    if (typeof sha256 !== 'string' || !DIGEST.test(sha256)) return [];
    if (!PICTURE_KINDS.includes(kind as PictureKind)) return [];
    const called = typeof name === 'string' ? pictureName(name) : undefined;
    return [{ sha256, kind: kind as PictureKind, ...(called ? { name: called } : {}) }];
  });
  return pictures.length > 0 ? pictures : undefined;
}

/** What a picture's file is called, without the folders it came from; undefined when nothing. */
export function pictureName(name: string): string | undefined {
  const last = name.split(/[\\/]/).at(-1)!;
  const plain = last.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
  if (plain.length <= MAX_NAME_LENGTH) return plain || undefined;
  const ending = /\.[a-z0-9]{1,5}$/i.exec(plain)?.[0] ?? '';
  return `${plain.slice(0, MAX_NAME_LENGTH - ending.length - 1)}…${ending}`;
}

/** What a picture is called for people and screen readers: its file's name, else which it is. */
export function pictureLabel(pictures: readonly CommentPicture[], index: number): string {
  const name = pictures[index]?.name;
  if (name) return name;
  return pictures.length > 1 ? `Picture ${index + 1} of ${pictures.length}` : 'Picture';
}

/** Why a picture of this size is not taken, and what to do; undefined when it is. */
export function pictureTooLarge(bytes: number, name?: string): string | undefined {
  if (bytes <= MAX_PICTURE_BYTES) return undefined;
  // Rounded up: never “4 MB, up to 4 MB”.
  const megabytes = (size: number) => `${Math.ceil((size / (1024 * 1024)) * 10) / 10} MB`;
  return `${name ? `“${name}”` : 'This picture'} is ${megabytes(bytes)}. A picture can have up to ${megabytes(MAX_PICTURE_BYTES)}, so that the paper’s folder stays light. Take a screenshot of the part you mean and add that.`;
}

const inPixels = (width: number, height: number) =>
  `${width.toLocaleString('en-US')} × ${height.toLocaleString('en-US')} pixels`;

/** Why a picture of this size once drawn is not taken, and what to do; undefined when it is. */
export function pictureTooWide(
  { width = 0, height = 0 }: { width?: number; height?: number },
  name?: string,
): string | undefined {
  if (width * height <= MAX_PICTURE_PIXELS) return undefined;
  return `${name ? `“${name}”` : 'This picture'} is ${inPixels(width, height)}. A picture can have up to ${MAX_PICTURE_PIXELS / 1e6} million pixels, such as 10,000 × 5,000. Take a screenshot of the part you mean and add that.`;
}

/** Said of a picture that does not say how large it is. */
export const pictureUnreadable = (name?: string): string =>
  `${name ? `“${name}”` : 'This picture'} cannot be read: it may be damaged. Take a screenshot of it and add that.`;

/**
 * Said in place of a picture that is there and is not drawn. It came with the paper's folder, and
 * no box of PalimTeX's would have taken it.
 */
export function pictureNotDrawn(info?: { width?: number; height?: number }): string {
  return info && pictureTooWide(info)
    ? `This picture is ${inPixels(info.width!, info.height!)}, too many to show.`
    : 'This picture cannot be shown: it may be damaged, or none.';
}

/** Said of a file that is none of the kinds taken. */
export const notAPicture = (name?: string): string =>
  `${name ? `“${name}”` : 'This'} is not a PNG, JPEG, GIF or WebP picture. Take a screenshot of it and add that.`;

/** Said when there are more than one comment takes. */
export const tooManyPictures = (): string =>
  `One comment takes up to ${plural(MAX_PICTURES, 'picture')}. Put the others in another one.`;

/** Said in place of a picture whose file is not in the paper's folder (yet). */
export const PICTURE_NOT_HERE =
  'This picture is not in the paper’s folder on this computer. It may still be on its way.';

/**
 * The words of an entry that has pictures: as written, or, when nothing was written, how many
 * there are, so that a version that knows no pictures shows something too.
 */
export const wordsWithPictures = (words: string, count: number): string =>
  words.trim() || count === 0 ? words : `(${plural(count, 'picture')})`;
