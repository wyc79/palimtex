/**
 * Undo and redo in Source and in a note (KF D133; no DOM, tested), on core's history like Document
 * View: only the person's own changes, around what others wrote. CodeMirror's own would put words
 * back into others' that have since taken their place.
 */
import {
  EditorSelection,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from '@codemirror/state';
import { EditorView, type Command } from '@codemirror/view';
import { EditHistory, placeAfter, textChanges, type TextChange } from '@palimtex/core/browser';
import type { EditStep } from '../shared/edit-keys.js';

const stepTaken = StateEffect.define<EditHistory>();

const field = StateField.define<EditHistory>({
  create: () => new EditHistory(),
  update(history, tr) {
    for (const effect of tr.effects) if (effect.is(stepTaken)) return effect.value;
    if (!tr.docChanged) return history;
    if (tr.annotation(Transaction.remote)) return history.follow(othersChanges(tr));
    const { main, ranges } = tr.startState.selection;
    return history.record(changesOf(tr), {
      typing: isTyping(tr),
      composing:
        tr.isUserEvent('input.type.compose') && !tr.isUserEvent('input.type.compose.start'),
      at: tr.annotation(Transaction.time)!,
      selection: [main, ...ranges.filter((range) => range !== main)].map(({ anchor, head }) => ({
        anchor,
        head,
      })),
    });
  },
});

/** What the person changed, as they did: a word typed over another replaces all of it. */
function changesOf(tr: Transaction): TextChange[] {
  const changes: TextChange[] = [];
  tr.changes.iterChanges((from, to, _from, _to, inserted) =>
    changes.push({
      from,
      removed: tr.startState.sliceDoc(from, to),
      inserted: inserted.toString(),
    }),
  );
  return changes;
}

/** What others changed, each place on its own also where a longer stretch was replaced. */
const othersChanges = (tr: Transaction): TextChange[] =>
  changesOf(tr).flatMap(({ from, removed, inserted }) =>
    textChanges(removed, inserted).map((change) => ({ ...change, from: from + change.from })),
  );

/** Letters typed or deleted one by one are taken back together, until a pause. */
const isTyping = (tr: Transaction): boolean =>
  tr.isUserEvent('input.type') || tr.isUserEvent('delete');

/** ⌘Z or ⌘Y: the text's own always, also with nothing to do, so the key goes no further. */
export const changeBack =
  (name: EditStep): Command =>
  ({ state, dispatch }) => {
    const history = state.field(field);
    const step: ReturnType<EditHistory['undo']> = name === 'undo' ? history.undo() : history.redo();
    if (!step || state.readOnly) return true;
    const last = step.changes.at(-1)!;
    const after = placeAfter(last.from + last.removed.length, step.changes);
    const ranges = step.selection?.map(({ anchor, head }) => EditorSelection.range(anchor, head));
    const selection = ranges ? EditorSelection.create(ranges) : { anchor: after };
    dispatch(
      state.update({
        changes: step.changes.map(({ from, removed, inserted }) => ({
          from,
          to: from + removed.length,
          insert: inserted,
        })),
        selection,
        effects: stepTaken.of(step.history),
        userEvent: name,
        scrollIntoView: true,
        filter: false,
      }),
    );
    return true;
  };

export const sourceHistory: Extension = [
  field,
  // Chosen from the Edit menu, or by voice.
  EditorView.domEventHandlers({
    beforeinput(event, view) {
      const name = { historyUndo: 'undo', historyRedo: 'redo' }[event.inputType] as EditStep;
      if (!name) return false;
      event.preventDefault();
      return changeBack(name)(view);
    },
  }),
];
