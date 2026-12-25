/** The keys of Source and of a note (no DOM, tested): CodeMirror's, ⌘S, and ⌘Y as on Windows. */
import { defaultKeymap, historyKeymap, indentWithTab, redo } from '@codemirror/commands';
import { searchKeymap } from '@codemirror/search';
import type { KeyBinding } from '@codemirror/view';

export function editorKeys(save: () => void): KeyBinding[] {
  return [
    {
      key: 'Mod-s',
      run: () => {
        save();
        return true;
      },
    },
    // CodeMirror has only ⇧⌘Z on macOS; ⌘Y does the same everywhere in the app (KF D133).
    { key: 'Mod-y', run: redo, preventDefault: true },
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    indentWithTab,
  ];
}
