/**
 * Where the person is in a source editor, for the left side's list (KF D125): the cursor as the
 * host counts it, and whether they went there or only typed. No DOM, tested.
 */
import { sendableUpdates } from '@codemirror/collab';
import { StateField, type EditorState, type Text } from '@codemirror/state';

/** Another one each time the cursor goes somewhere; text changed around it leaves it. */
const visit = StateField.define<symbol>({
  create: () => Symbol('visit'),
  update(value, { startState, newSelection, changes }) {
    const before = startState.selection.main.head;
    const now = newSelection.main.head;
    const stayed = changes.mapPos(before, -1) <= now && now <= changes.mapPos(before, 1);
    return stayed ? value : Symbol('visit');
  },
});

/** Follows the cursor of a source editor that is a `collab` client. */
export const sourceCursor = visit;

export function visitOf(state: EditorState): symbol {
  return state.field(visit);
}

/**
 * The cursor as an offset in the file as the host has it (`hostText`): without what was typed and
 * is still on its way there, and with the file's line endings.
 */
export function cursorInFile(state: EditorState, hostText: Text, eol: string): number {
  const cursor = sendableUpdates(state).reduceRight(
    (at, { changes }) => changes.invertedDesc.mapPos(at),
    state.selection.main.head,
  );
  return cursor + (hostText.lineAt(cursor).number - 1) * (eol.length - 1);
}
