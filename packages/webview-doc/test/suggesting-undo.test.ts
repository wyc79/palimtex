import type { Revision, SourceOp } from '@palimtex/core';
import { makeOp } from '@palimtex/core/browser';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  createNativeEditingPlugins,
  hydrateInlineRevisionsIntoDoc,
  palimtexSchema,
  patchRevisionIdsOnMarks,
  planSuggestingSync,
  projectLatexToDoc,
  redrawKeepingHistory,
  rewriteSuggestingTransaction,
  runHistory,
  toggleBoldCommand,
} from '@palimtex/webview-doc';

const SRC = [
  'The slow kettle boiled over at noon.',
  '',
  'Every station was timed twice by the same person.',
  '',
].join('\n');
const FILE = 'kettle.tex';
const NOW = '2026-01-01T00:00:00Z';

/** Document View in Suggesting, without a browser: edits, what the host stores, and redraws. */
class Suggesting {
  readonly proj = projectLatexToDoc(SRC);
  revisions: Revision[] = [];
  private tracked = new Set<string>();
  state = EditorState.create({
    schema: palimtexSchema,
    doc: this.proj.doc,
    plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
  });

  private dispatch = (tr: Transaction): void => {
    this.state = this.state.apply(tr);
  };
  private edit(tr: Transaction): void {
    this.dispatch(rewriteSuggestingTransaction(this.state, tr));
  }
  select(words: string): this {
    let at = -1;
    this.state.doc.descendants((node, pos) => {
      const found = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && found >= 0) at = pos + found;
    });
    if (at < 0) throw new Error(`not in the text: ${words}`);
    this.dispatch(
      this.state.tr.setSelection(TextSelection.create(this.state.doc, at, at + words.length)),
    );
    return this;
  }
  type(words: string): this {
    for (const letter of words) this.edit(this.state.tr.insertText(letter));
    return this;
  }
  cut(): this {
    this.edit(this.state.tr.deleteSelection());
    return this;
  }
  bold(): this {
    toggleBoldCommand(this.state, this.dispatch);
    return this;
  }
  undo(): this {
    runHistory('undo', () => this.state, this.dispatch);
    return this;
  }
  redo(): this {
    runHistory('redo', () => this.state, this.dispatch);
    return this;
  }

  private store(ops: SourceOp[]): Revision {
    const revision: Revision = {
      revisionId: `REV-${this.revisions.length + 1}`,
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: ops,
      assetOps: [],
      status: 'pending',
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.revisions.push(revision);
    return revision;
  }
  private settle(ids: string[], status: 'superseded' | 'rejected'): void {
    this.revisions = this.revisions.map((rev) =>
      ids.includes(rev.revisionId) ? { ...rev, status } : rev,
    );
  }
  /** The host stores what was typed and answers; the marks get the suggestions' numbers. */
  stored(): this {
    const { syncOps } = planSuggestingSync(
      SRC,
      FILE,
      this.proj,
      this.state.doc,
      this.revisions,
      new Set(),
      this.tracked,
    );
    for (const item of syncOps) {
      if (item.action === 'reject') this.settle([item.revisionId], 'rejected');
      else {
        if (item.action === 'supersede') this.settle(item.oldRevisionIds, 'superseded');
        for (const { sourceOps } of item.revisions)
          this.tracked.add(this.store(sourceOps as SourceOp[]).revisionId);
      }
    }
    const patch = patchRevisionIdsOnMarks(this.state, this.proj, FILE, this.revisions);
    if (patch) this.dispatch(patch);
    return this;
  }
  /** Another's suggestion comes in: the text is drawn again with it. */
  arrives(words: string, replacement: string): this {
    const at = SRC.indexOf(words);
    this.store([makeOp(SRC, FILE, at, at + words.length, replacement, 'replace')]);
    return this.redrawn();
  }
  redrawn(): this {
    const { doc } = hydrateInlineRevisionsIntoDoc(SRC, FILE, this.proj, this.revisions);
    const tr = redrawKeepingHistory(this.state, doc);
    if (!tr) throw new Error('drawn anew, the history lost');
    this.dispatch(tr);
    expect(this.state.doc.eq(doc)).toBe(true);
    return this;
  }
  /** The text with what is struck in `[-…-]` and what is put in in `{+…+}`. */
  get text(): string {
    const out: string[] = [];
    this.state.doc.descendants((node) => {
      if (!node.isText) return;
      const has = (name: string) => node.marks.some((mark) => mark.type.name === name);
      const words = has('bold') ? `*${node.text}*` : node.text!;
      out.push(
        has('pending_delete') ? `[-${words}-]` : has('pending_insert') ? `{+${words}+}` : words,
      );
    });
    return out.join('');
  }
  open(): string[] {
    return this.revisions.filter((rev) => rev.status === 'pending').map((rev) => rev.revisionId);
  }
}

const PLAIN =
  'The slow kettle boiled over at noon.Every station was timed twice by the same person.';

describe('KF-D133 undo and redo in Suggesting', () => {
  it('takes back words struck out, also once they are stored as a suggestion', () => {
    const view = new Suggesting().select('slow ').cut().stored();
    expect(view.text).toContain('The [-slow -]kettle');
    expect(view.undo().text).toBe(PLAIN);
    expect(view.stored().open()).toEqual([]);
    expect(view.redo().text).toContain('The [-slow -]kettle');
    expect(view.stored().open()).toHaveLength(1);
  });

  it('takes back words typed over others whole: what was typed goes, what was struck comes back', () => {
    const view = new Suggesting().select('slow').type('old').stored();
    expect(view.text).toContain('The [-slow-]{+old+} kettle');
    expect(view.undo().text).toBe(PLAIN);
  });

  it('takes back bold once it is stored', () => {
    const view = new Suggesting().select('noon').bold();
    expect(view.text).toContain('*noon*');
    expect(view.stored().undo().text).toBe(PLAIN);
  });

  it('gives back an earlier strike that a longer one went over', () => {
    const view = new Suggesting().select('kettle').cut().stored();
    const before = view.text;
    view.select('slow ');
    const { from } = view.state.selection;
    view.state = view.state.apply(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, from, from + 11)),
    );
    view.cut().stored();
    expect(view.text).toContain('[-slow kettle-]');
    expect(view.undo().text).toBe(before);
  });

  it('still takes back what was typed after another’s suggestion came in, there or beside it', () => {
    for (const [words, replacement] of [
      ['timed twice', 'timed'],
      ['at noon', 'at lunch'],
      ['The', 'One'],
    ] as const) {
      const view = new Suggesting().select('kettle').type('pan').stored();
      const alone = new Suggesting().arrives(words, replacement).text;
      view.arrives(words, replacement);
      expect(view.text).toContain('[-kettle-]{+pan+}');
      expect(view.undo().text).toBe(alone);
      expect(view.redo().text).toContain('[-kettle-]{+pan+}');
    }
  });

  it('goes on to the change before when one is gone already', () => {
    const view = new Suggesting().select('noon').type('dusk').stored().select('twice').type('once');
    view.stored();
    // The newest one was rejected in the review list: its words are as they were.
    view.revisions = view.revisions.map((rev) =>
      rev.sourceOps[0]!.replacement === 'once' ? { ...rev, status: 'rejected' as const } : rev,
    );
    view.redrawn();
    expect(view.text).toContain('[-noon-]{+dusk+}');
    expect(view.undo().text).toBe(PLAIN);
  });

  it('has nothing to bring back after a new change', () => {
    const view = new Suggesting().select('slow').type('old').stored().undo().select('noon');
    view.type('dusk');
    const { text } = view;
    expect(view.redo().text).toBe(text);
  });
});
