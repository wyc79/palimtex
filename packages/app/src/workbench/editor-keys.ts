/** The keys of Source and of a note (no DOM, tested): CodeMirror's, ⌘S, and undo and redo. */
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import type { KeyBinding } from '@codemirror/view';
import { sourceFindKeys } from './find-in-source.js';
import { changeBack } from './source-history.js';

export function editorKeys(save: () => void): KeyBinding[] {
  return [
    {
      key: 'Mod-s',
      run: () => {
        save();
        return true;
      },
    },
    { key: 'Mod-z', run: changeBack('undo') },
    { key: 'Mod-y', run: changeBack('redo') },
    { key: 'Mod-Shift-z', run: changeBack('redo') },
    ...defaultKeymap,
    ...sourceFindKeys,
    indentWithTab,
  ];
}
