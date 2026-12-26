/**
 * New note and New file (KF D76, D83): what is asked, what it says will be made while that is
 * typed, and where a note went (KF D134). No DOM, tested.
 */
import {
  folderPath,
  newFileHint,
  newFilePath,
  noteFileName,
  noteName,
} from '../shared/open-with.js';
import { HostMethods, type QuickInputState } from '../shared/protocol.js';
import type { QuickController, QuickInputWidget } from './quick-input.js';

export interface NewFilesDeps {
  quick: Pick<QuickInputWidget, 'show' | 'hide'>;
  /** An id no other box has. */
  nextId(): string;
  /** Have the host make it; its path in the paper. */
  make(method: string, name: string, folder: string): Promise<string>;
  /** It was made: open it, and say where it is. */
  made(relPath: string, kind: 'note' | 'file'): void;
}

interface Asked {
  kind: 'note' | 'file';
  title: string;
  placeholder: string;
  prompt: string;
  method: string;
  fileOf(typed: string): string;
  about?(file: string): string;
  /** Its folder is asked too. */
  asksFolder?: true;
}

const NOTE: Asked = {
  kind: 'note',
  title: 'New note',
  placeholder: 'What is it about?',
  prompt: 'A Markdown file of this paper.',
  method: HostMethods.createNote,
  fileOf: noteFileName,
  asksFolder: true,
};

const FILE: Asked = {
  kind: 'file',
  title: 'New file',
  placeholder: 'Its name and ending, such as plot.py or sections/limits.tex',
  prompt: 'An empty file of any kind. A slash puts it in a folder.',
  method: HostMethods.createFile,
  fileOf: newFilePath,
  about: newFileHint,
};

export function newFiles(deps: NewFilesDeps): {
  /** `into`: the folder it goes in unless the person changes it. */
  note(into: string): void;
  file(into: string): void;
} {
  /** Ask for a name, saying what it makes while it is typed; then make it. */
  const ask = (what: Asked, into: string): void => {
    const id = deps.nextId();
    const state = (typed: string, folder: string, problem?: string): QuickInputState => {
      const file = what.fileOf(typed);
      const makes = `Makes ${folder ? `${folder}/` : ''}${file}`;
      return {
        id,
        kind: 'input',
        title: what.title,
        placeholder: what.placeholder,
        prompt: file ? [makes, what.about?.(file)].filter(Boolean).join('. ') : what.prompt,
        validationMessage: problem,
        ...(what.asksFolder
          ? { second: { label: 'Folder', value: into, placeholder: 'The paper’s folder' } }
          : {}),
      };
    };
    const controller: QuickController = {
      value: (typed, folder = into) =>
        deps.quick.show(state(typed, folderPath(folder)), controller),
      accept: (typed, _selected, given = into) => {
        if (!what.fileOf(typed)) return;
        const folder = folderPath(given);
        deps.make(what.method, typed, folder).then(
          (relPath) => {
            deps.quick.hide(id);
            deps.made(relPath, what.kind);
          },
          (error: unknown) => {
            const problem = error instanceof Error ? error.message : String(error);
            deps.quick.show(state(typed, folder, problem), controller);
          },
        );
      },
      hide: () => undefined,
    };
    deps.quick.show(state('', into), controller);
  };
  return { note: (into) => ask(NOTE, into), file: (into) => ask(FILE, into) };
}

/** Where a note just made is, for the notice (KF D134). */
export function whereNoteIs(relPath: string): string {
  const at = relPath.lastIndexOf('/');
  const place = at < 0 ? 'in the paper’s folder' : `in the folder ${relPath.slice(0, at)}`;
  return `The note “${noteName(relPath.slice(at + 1))}” is ${place}.`;
}
