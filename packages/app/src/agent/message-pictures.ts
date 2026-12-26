/**
 * Pictures of messages typed in the Agent tab. A message stays on this computer with its
 * conversation, and so do they: in the agent's data beside the conversations, as long as one of
 * those has them, and never in the paper's folder.
 */
import * as path from 'node:path';
import {
  PictureShelf,
  pictureFileName,
  pictureOfFile,
  toPosix,
  type CommentPicture,
} from '@palimtex/core';

/** The agent's folder in a window's storage. */
export const agentDataDir = (workspaceStoragePath: string): string =>
  path.join(workspaceStoragePath, 'agent');

export const messagePictures = (dataDir: string): PictureShelf =>
  new PictureShelf(path.join(dataDir, 'pictures'));

/** The folder the agent is told they are in: none of the paper's, and none of this computer's. */
const TOLD_FOLDER = 'conversation-pictures';

export const toldPath = (picture: CommentPicture): string =>
  `${TOLD_FOLDER}/${pictureFileName(picture)}`;

/** The picture of a file in `folder`, by the path the agent gives; undefined for any other path. */
export function pictureIn(folder: string, file: unknown): CommentPicture | undefined {
  const { dir, base } = path.posix.parse(path.posix.normalize(toPosix(String(file ?? ''))));
  return dir === folder ? pictureOfFile(base) : undefined;
}

export const messagePictureAt = (file: unknown): CommentPicture | undefined =>
  pictureIn(TOLD_FOLDER, file);
