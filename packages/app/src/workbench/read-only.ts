/**
 * A file in the source editor that can only be read: why, said above its text for as long as that
 * is so. Its text still follows the file. The rules are tested without a page.
 */
import { EditorState, Transaction, type Extension } from '@codemirror/state';
import { showPanel } from '@codemirror/view';
import { h } from './dom.js';

export function onlyRead(why: string): Extension {
  return [
    EditorState.readOnly.of(true),
    // Not every command asks whether the text may change.
    EditorState.transactionFilter.of((change) =>
      change.docChanged && !change.annotation(Transaction.remote) ? [] : change,
    ),
    showPanel.of(() => ({ top: true, dom: h('p', { class: 'only-read', role: 'note' }, why) })),
  ];
}
