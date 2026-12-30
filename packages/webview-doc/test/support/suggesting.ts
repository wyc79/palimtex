/**
 * Document View in Suggesting without a browser (KF D133): edits as the browser makes them, what
 * the host stores and says, in the extension's order, and redraws.
 */
import type { Revision, SourceOp } from '@palimtex/core';
import {
  type Writer,
  applyOps,
  editsAfter,
  isChangingRevision,
  madeFrom,
  makeOp,
  opsAfter,
  rebaseOp,
  recordWriters,
  sha256Pure,
  validateOp,
  writersOf,
  writtenEdits,
} from '@palimtex/core/browser';
import { joinForward, setBlockType, wrapIn } from 'prosemirror-commands';
import { Fragment, type Node as PMNode, Slice } from 'prosemirror-model';
import {
  AllSelection,
  type Command,
  EditorState,
  NodeSelection,
  type Plugin,
  TextSelection,
  type Transaction,
} from 'prosemirror-state';
import { dropPoint } from 'prosemirror-transform';
import { expect } from 'vitest';
import {
  SuggestedText,
  createNativeEditingPlugins,
  parseHeldTexts,
  palimtexSchema,
  patchRevisionIdsOnMarks,
  rewriteSuggestingTransaction,
  safeBackspace,
  safeDelete,
  safeEnterCommand,
  toggleBoldCommand,
  toggleItalicCommand,
  toggleUnderlineCommand,
  writerDecorations,
} from '@palimtex/webview-doc';
import { formatsAfter, selectionAfter } from '../../src/redrawn.js';
import { applyLineBackspace, applyWordBackspace, dispatchTypedKey } from './editing.js';

export const SRC = [
  'The slow kettle boiled over at noon.',
  '',
  'Every station was timed twice by the same person.',
  '',
].join('\n');
export const FILE = 'kettle.tex';
const NOW = '2026-01-01T00:00:00Z';
export const ANA: Writer = { kind: 'human', name: 'ana' };
export const CLAUDE: Writer = { kind: 'agent', name: 'claude' };

export class Suggesting {
  /** The file as the view has been told, and as it is saved. */
  source = SRC;
  saved = SRC;
  revisions: Revision[] = [];
  /** The texts the view had, by their hash: its suggestions are made on one of them. */
  private readonly texts = new Map<string, string>();
  /** Each decision the view asked for: the suggestion's words, and whether ⌘Z took them back. */
  settled: string[] = [];
  /** Dropped colliding unstored words captured for the conflict banner (KF-D192). */
  droppedBanner: string | null = null;
  /** The words of every banner there was. */
  banners: string[] = [];
  shown = new SuggestedText();
  state: EditorState;
  private clock = 0;
  private readonly extraPlugins?: () => Plugin[];
  private readonly preserveSelection: boolean;

  constructor(
    source = SRC,
    opts: { extraPlugins?: () => Plugin[]; preserveSelection?: boolean } = {},
  ) {
    this.extraPlugins = opts.extraPlugins;
    this.preserveSelection = opts.preserveSelection ?? false;
    this.source = source;
    this.saved = source;
    this.texts.set(sha256Pure(source), source);
    this.shown.me = ANA;
    this.state = this.newState(this.shown.read(this.host())!);
  }

  /** Numbers of edits made from the view beside the text, which the host stores for it. */
  private readonly here = new Set<string>();
  /** How often others have changed the file as it is saved, and as the view has been told. */
  private savedByOthers = 0;
  private changesByOthers = 0;
  private host = () => ({
    relPath: FILE,
    source: this.source,
    revisions: this.revisions,
    changesByOthers: this.changesByOthers,
    isOwn: (op: SourceOp) => this.here.has(op.opId),
  });
  private newState = (doc: PMNode) =>
    EditorState.create({
      schema: palimtexSchema,
      doc,
      plugins: [
        ...(this.extraPlugins ? this.extraPlugins() : []),
        ...createNativeEditingPlugins({ getMode: () => 'suggesting' }),
      ],
    });
  /** The person did something: a second after what they did before. */
  private act(typing: boolean, change: (dispatch: (tr: Transaction) => void) => void): this {
    this.clock += 1000;
    change((tr) => {
      this.state = this.state.apply(rewriteSuggestingTransaction(this.state, tr));
      if (tr.docChanged) this.shown.edited(this.state.doc, { typing, at: this.clock });
    });
    return this.leaves();
  }
  /** What the view does once the cursor is in another paragraph, or it lost the keys. */
  private leaves(hasLeft = false): this {
    const sign = () => this.shown.dollarSign(this.state, hasLeft);
    for (let next = sign(); next; next = sign()) {
      this.state = this.state.apply(next);
      this.shown.signed(this.state.doc, this.clock);
    }
    return this;
  }
  blur = (): this => this.leaves(true);
  private find(words: string): number {
    let at = -1;
    this.state.doc.descendants((node, pos) => {
      const found = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && found >= 0) at = pos + found;
    });
    if (at < 0) throw new Error(`not in the text: ${words}`);
    return at;
  }
  private put(from: number, to = from): this {
    const selection = TextSelection.create(this.state.doc, from, to);
    this.state = this.state.apply(this.state.tr.setSelection(selection));
    return this.leaves();
  }
  select(words: string): this {
    const at = this.find(words);
    return this.put(at, at + words.length);
  }
  selectFrom(words: string, length: number): this {
    const at = this.find(words);
    return this.put(at, at + length);
  }
  before(words: string): this {
    return this.put(this.find(words));
  }
  /** Chosen from the start of some words to the end of others, in another paragraph too. */
  across(from: string, to: string): this {
    return this.put(this.find(from), this.find(to) + to.length);
  }
  /** From right after some words to right after others: an item with its bullet, for one. */
  acrossAfter(from: string, to: string): this {
    return this.put(this.find(from) + from.length, this.find(to) + to.length);
  }
  /** The next `length` letters after the cursor. */
  selectOn(length: number): this {
    const { from } = this.state.selection;
    return this.put(from, from + length);
  }
  after(words: string): this {
    return this.put(this.find(words) + words.length);
  }
  /** Some place of the text, `length` letters of its paragraph chosen from there. */
  anywhere(at: number, length: number): this {
    const { doc } = this.state;
    const $from = TextSelection.near(doc.resolve(at % (doc.content.size + 1))).$from;
    return this.put($from.pos, Math.min($from.pos + length, $from.end()));
  }
  at(pos: number): this {
    return this.put(pos);
  }
  /** All from one place of the text to another. */
  span(from: number, to: number): this {
    return this.put(from, to);
  }
  all(): this {
    const { doc, tr } = this.state;
    this.state = this.state.apply(tr.setSelection(new AllSelection(doc)));
    return this;
  }
  /** The equation, figure or other block that holds `latex`, chosen whole. */
  choose(latex: string): this {
    this.state.doc.forEach((node, pos) => {
      if (!String(node.attrs.rawLatex ?? '').includes(latex)) return;
      const selection = NodeSelection.create(this.state.doc, pos);
      this.state = this.state.apply(this.state.tr.setSelection(selection));
    });
    return this;
  }
  type(words: string): this {
    return this.act(true, (dispatch) => {
      for (const letter of words) dispatch(this.state.tr.insertText(letter));
    });
  }
  /** Type through active plugins (`handleTextInput` / inputRules / command menu). */
  typeKeys(words: string): this {
    return this.act(true, (dispatch) => {
      for (const letter of words) {
        dispatchTypedKey(
          () => this.state,
          dispatch,
          letter,
          () => dispatch(this.state.tr.insertText(letter)),
        );
      }
    });
  }
  /** Run any ProseMirror command in Suggesting. */
  run(command: Command, typing = false): this {
    return this.act(typing, (dispatch) => command(this.state, dispatch));
  }
  /** The formats at the cursor switched off, as with ⌘B again: what is typed next is plain. */
  plain(): this {
    this.state = this.state.apply(this.state.tr.setStoredMarks([]));
    return this;
  }
  /** "- " typed at the start of a paragraph. */
  list(): this {
    return this.act(false, (dispatch) =>
      wrapIn(palimtexSchema.nodes.bullet_list)(this.state, dispatch),
    );
  }
  /** Paragraphs pasted, as the browser gives them. */
  paste(...paragraphs: string[]): this {
    const { paragraph } = palimtexSchema.nodes;
    const nodes = paragraphs.map((words) =>
      paragraph.create(null, words ? palimtexSchema.text(words) : null),
    );
    return this.act(false, (dispatch) =>
      dispatch(this.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 1, 1))),
    );
  }
  pasteSlice(slice: Slice): this {
    return this.act(false, (dispatch) =>
      dispatch(
        this.state.tr.replaceSelection(slice).setMeta('paste', true).setMeta('uiEvent', 'paste'),
      ),
    );
  }
  /** What was cut last, as the clipboard has it: the words alone, without those struck in them. */
  private clipboard = Slice.empty;
  cut(): this {
    this.clipboard = this.chosenWords();
    return this.act(false, (dispatch) => dispatch(this.state.tr.deleteSelection()));
  }
  private chosenWords(): Slice {
    const { content, openStart, openEnd } = this.state.selection.content();
    const words = (fragment: Fragment): Fragment => {
      const nodes: PMNode[] = [];
      fragment.forEach((node) => {
        if (node.marks.some(({ type }) => type.name === 'pending_delete')) return;
        const marks = node.marks.filter(({ type }) => type.name !== 'pending_insert');
        nodes.push(node.isLeaf ? node.mark(marks) : node.copy(words(node.content)));
      });
      return Fragment.from(nodes);
    };
    return new Slice(words(content), openStart, openEnd);
  }
  /** What was cut pasted where the cursor is. */
  pasteCut = (): this => this.pasteSlice(this.clipboard);
  /** What is selected dragged to right before or after some words, as ProseMirror drops it. */
  drag(side: 'before' | 'after', words: string): this {
    const slice = this.chosenWords();
    const to = this.find(words) + (side === 'after' ? words.length : 0);
    return this.act(false, (dispatch) => {
      const { tr, doc } = this.state;
      const at = dropPoint(doc, to, slice) ?? to;
      tr.deleteSelection();
      const pos = tr.mapping.map(at);
      dispatch(tr.replaceRange(pos, pos, slice).setMeta('uiEvent', 'drop'));
    });
  }
  bold(): this {
    return this.act(false, (dispatch) => toggleBoldCommand(this.state, dispatch));
  }
  italic(): this {
    return this.act(false, (dispatch) => toggleItalicCommand(this.state, dispatch));
  }
  underline(): this {
    return this.act(false, (dispatch) => toggleUnderlineCommand(this.state, dispatch));
  }
  enter(): this {
    return this.act(false, (dispatch) => safeEnterCommand(this.state, dispatch));
  }
  heading(words: string): this {
    const attrs = { level: 1, latexCmd: 'section', starred: false };
    this.act(false, (dispatch) =>
      setBlockType(palimtexSchema.nodes.heading, attrs)(this.state, dispatch),
    );
    return this.type(words);
  }
  joinNext(): this {
    return this.act(false, (dispatch) => joinForward(this.state, dispatch));
  }
  backspace(): this {
    return this.act(true, (dispatch) => {
      if (safeBackspace(this.state, dispatch)) return;
      const { from } = this.state.selection;
      if (from > 1) dispatch(this.state.tr.delete(from - 1, from));
    });
  }
  delete(): this {
    return this.act(true, (dispatch) => {
      if (safeDelete(this.state, dispatch)) return;
      const { from, $from } = this.state.selection;
      if ($from.nodeAfter?.isText) dispatch(this.state.tr.delete(from, from + 1));
    });
  }
  wordBackspace(): this {
    return this.act(true, (dispatch) => applyWordBackspace(this.state, dispatch));
  }
  lineBackspace(): this {
    return this.act(true, (dispatch) => applyLineBackspace(this.state, dispatch));
  }
  /** The LaTeX of an equation or a figure changed in its box or its card. */
  beside(latex: string, by: string): this {
    const from = this.source.indexOf(latex);
    if (from < 0) throw new Error(`not in the file: ${latex}`);
    this.shown.changed({ from, to: from + latex.length, replacement: by }, this.state.doc);
    return this;
  }
  /** A figure put in after some words with + Figure: the host makes the suggestion. */
  figureAfter(words: string, latex: string, picture?: string): this {
    const at = this.saved.indexOf(words) + words.length;
    const op = makeOp(this.saved, FILE, at, at, latex, 'figure_insert');
    this.here.add(op.opId);
    const revision = this.store([op]);
    if (picture) {
      const stagedRelPath = `palimtex/staging/assets/${picture}`;
      const asset = { assetOpId: 'AST-1', kind: 'import_new' as const, targetRelPath: picture };
      revision.assetOps = [{ ...asset, stagedRelPath, sha256: '' }] as Revision['assetOps'];
    }
    return this.told();
  }
  private press(step: 'undo' | 'redo'): this {
    const doc = this.shown.changeBack(step, this.state.doc);
    if (doc) this.state = this.newState(doc);
    return this;
  }
  undo = () => this.press('undo');
  redo = () => this.press('redo');

  /** Stored with whose its words are, as core records it: `by` made it of the suggestions `old`. */
  private store(
    ops: SourceOp[],
    id = `REV-${this.revisions.length + 1}`,
    by = ANA,
    old: readonly Revision[] = [],
  ): Revision {
    const ids = old.map((rev) => rev.revisionId);
    const earlier = madeFrom(this.revisions, ids);
    const edits = editsAfter(
      old.flatMap((rev) => writtenEdits(rev)),
      ops,
      by,
      earlier.flatMap((rev) => writtenEdits(rev)),
    );
    const revision: Revision = {
      revisionId: id,
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: ops,
      writtenBy: recordWriters(edits, [
        ...[...old, ...earlier].flatMap((rev) => writersOf(rev)),
        by,
      ]),
      assetOps: [],
      status: 'pending',
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.revisions = [...this.revisions, revision];
    return revision;
  }
  private settle(id: string, status: Revision['status']): void {
    this.revisions = this.revisions.map((rev) =>
      rev.revisionId === id ? { ...rev, status } : rev,
    );
  }
  private supersede(id: string, supersededBy: string[], actor = ANA): void {
    const decision = { outcome: 'superseded' as const, actor, at: NOW, supersededBy };
    this.revisions = this.revisions.map((rev) =>
      rev.revisionId === id ? { ...rev, status: 'superseded', decision } : rev,
    );
  }
  /** The paper is closed while `meanwhile` happens, and opened again: a view of its own. */
  away(meanwhile: () => void = () => {}): this {
    const held = this.shown.heldIn(this.state.doc);
    const kept = parseHeldTexts(JSON.parse(JSON.stringify(held ? [held] : [])));
    this.isAway = true;
    meanwhile();
    this.isAway = false;
    this.shown = new SuggestedText();
    this.shown.me = ANA;
    this.source = this.saved;
    this.changesByOthers = this.savedByOthers;
    this.texts.set(sha256Pure(this.source), this.source);
    this.state = this.newState(this.shown.read({ ...this.host(), held: kept[0] })!);
    this.hearCollision();
    return this;
  }
  private hearCollision(): void {
    const dropped = this.shown.consumeCollision();
    if (dropped === null) return;
    this.droppedBanner = dropped;
    this.banners.push(dropped);
  }
  private isAway = false;
  /** The view is told what the host has now. */
  private told(reply: { created?: ReadonlySet<string>; refused?: readonly number[] } = {}): this {
    if (this.isAway) return this;
    const prev = this.state;
    const doc = this.shown.read({ ...this.host(), ...reply }, prev.doc);
    this.hearCollision();
    if (doc) {
      if (this.preserveSelection) {
        const selection = selectionAfter(prev, doc);
        const plain = this.newState(doc);
        const withSel = selection ? plain.apply(plain.tr.setSelection(selection)) : plain;
        const formats = formatsAfter(prev, withSel);
        this.state = formats ? withSel.apply(withSel.tr.setStoredMarks(formats)) : withSel;
      } else {
        this.state = this.newState(doc);
      }
    }
    const patch = patchRevisionIdsOnMarks(this.state, this.shown.proj, FILE, this.shown.marked());
    if (patch) {
      const marks = this.preserveSelection ? this.state.storedMarks : undefined;
      const next = this.state.apply(patch);
      this.state = marks ? next.apply(next.tr.setStoredMarks(marks)) : next;
    }
    return this;
  }
  /** Plan a `suggest.sync` without delivering the host's reply yet (in-flight sync). */
  beginSync() {
    return this.shown.plan(this.state.doc);
  }
  /** Record `ops` on the host as `suggest.sync` does, without telling the closed view yet. */
  commitSync(ops: ReturnType<SuggestedText['plan']>): {
    created: Set<string>;
    refused: number[];
  } {
    const created = new Set<string>();
    const refused: number[] = [];
    for (const [i, item] of ops.entries()) {
      if (item.action === 'reject') {
        const rev = this.revisions.find((one) => one.revisionId === item.revisionId)!;
        if (!isChangingRevision(rev)) continue;
        const how = item.takenBack ? 'taken back' : 'rejected';
        this.settled.push(`${how}: ${rev.sourceOps[0]!.replacement}`);
        this.settle(item.revisionId, 'rejected');
        continue;
      }
      const placed = item.revisions.map(({ sourceOps }) => {
        const made = this.texts.get((sourceOps as SourceOp[])[0]!.baseSha256)!;
        return opsAfter(sourceOps as SourceOp[], made, this.saved);
      });
      if (placed.some((one) => !one)) {
        refused.push(i);
        continue;
      }
      const replaced = item.action === 'supersede' ? item.oldRevisionIds : [];
      const old = this.revisions.filter((rev) => replaced.includes(rev.revisionId));
      const made = placed.map((ops) => this.store(ops!, undefined, ANA, old).revisionId);
      replaced.forEach((id) => this.supersede(id, made));
      for (const id of made) created.add(id);
    }
    this.refused += refused.length;
    return { created, refused };
  }
  /** The view's sync is sent, the person goes on, and then the host answers, as the extension. */
  stored(meanwhile: () => void = () => {}): this {
    const ops = this.beginSync();
    meanwhile();
    return this.told(this.commitSync(ops));
  }
  /** The same where none of it could be stored: PalimTeX's records cannot be written just then. */
  notStored(meanwhile: () => void = () => {}): this {
    const refused = this.beginSync().map((_op, i) => i);
    meanwhile();
    this.refused += refused.length;
    return this.told({ created: new Set(), refused });
  }
  /** How many suggestions could not be stored as the text was then. */
  refused = 0;
  private op(words: string, replacement: string): SourceOp {
    const at = this.saved.indexOf(words);
    if (at < 0) throw new Error(`not in the file: ${words}`);
    return makeOp(this.saved, FILE, at, at + words.length, replacement, 'replace');
  }
  /** An agent's suggestion comes in. */
  arrives(...changes: [string, string][]): this {
    return this.arrivesFrom(CLAUDE, ...changes);
  }
  /** The same without the words that are there already: a paragraph after one is put in after it. */
  arrivesOnly(...changes: [string, string][]): this {
    const ops = changes.map(([words, by]) => {
      const { from, to } = this.op(words, by);
      if (by.startsWith(words))
        return makeOp(this.saved, FILE, to, to, by.slice(words.length), 'insert');
      if (by.endsWith(words))
        return makeOp(this.saved, FILE, from, from, by.slice(0, -words.length), 'insert');
      return this.op(words, by);
    });
    this.store(ops, `AGENT-${this.revisions.length + 1}`, CLAUDE);
    return this.told();
  }
  /** The same from anybody. */
  arrivesFrom(writer: Writer, ...changes: [string, string][]): this {
    this.store(
      changes.map(([words, by]) => this.op(words, by)),
      `${writer.kind === 'agent' ? 'AGENT' : 'OTHER'}-${this.revisions.length + 1}`,
      writer,
    );
    return this.told();
  }
  /** An agent suggests another last word for what a suggestion that is still open puts in. */
  arrivesOn(replacement: string, by: string): this {
    const [first] = this.pending().filter((op) => op.replacement === replacement);
    const word = replacement.split(' ').at(-1)!;
    const at = first!.from + replacement.length - word.length;
    const text = applyOps(this.saved, [first!]);
    const op = makeOp(text, FILE, at, at + word.length, by, 'replace');
    this.store([op], `AGENT-${this.revisions.length + 1}`, CLAUDE);
    return this.told();
  }
  /** The person suggests from another place: Revert in History, Replace in PDF View. */
  suggestedBeside = (...changes: [string, string][]): this => this.arrivesFrom(ANA, ...changes);
  /** An agent, or `writer`, suggests words after others. */
  arrivesAfter(words: string, put: string, writer = CLAUDE): this {
    const at = this.saved.indexOf(words) + words.length;
    this.store(
      [makeOp(this.saved, FILE, at, at, put, 'insert')],
      `${writer.kind === 'agent' ? 'AGENT' : 'OTHER'}-${this.revisions.length + 1}`,
      writer,
    );
    return this.told();
  }
  /** Another mode chosen, and Suggesting again: the text is drawn anew from what is stored. */
  reopened(): this {
    this.state = this.newState(this.shown.read(this.host())!);
    return this;
  }
  /**
   * Decided by the person in the review list. Accepted, the view is told of it with the text it has
   * already; the new text comes a moment later, with `meanwhile` between them.
   */
  decide(replacement: string, status: 'accepted' | 'rejected', meanwhile = () => {}): this {
    const rev = this.revisions.find(
      (one) => isChangingRevision(one) && one.sourceOps[0]!.replacement === replacement,
    )!;
    this.settle(rev.revisionId, status);
    if (status === 'rejected') return this.told();
    // Core carries the others through what it puts in the file.
    const after = applyOps(this.saved, rev.sourceOps);
    // One in conflict can have its old place past the file's end.
    const isIn = (op: SourceOp) => op.to <= this.saved.length;
    this.move((op) => {
      const moved = isIn(op) ? opsAfter([op], this.saved, after)?.[0] : undefined;
      // One on words that only the accepted one puts in is where it is now.
      return moved ?? (validateOp(after, op).ok ? op : undefined);
    });
    this.saved = after;
    this.told();
    meanwhile();
    return this.reloaded();
  }
  /** The same by somebody else: an agent in a terminal, a co-author in the paper's folder. */
  decideElsewhere(replacement: string, status: 'accepted' | 'rejected'): this {
    this.savedByOthers += 1;
    return this.decide(replacement, status);
  }
  /** Other words for a suggestion, given by `by` in the review list's Edit box. */
  amended(replacement: string, words: string, by = ANA): this {
    const rev = this.revisions.find(
      (one) => isChangingRevision(one) && one.sourceOps[0]!.replacement === replacement,
    )!;
    const ops = rev.sourceOps.map((op) => ({ ...op, opId: `${op.opId}-b`, replacement: words }));
    const { revisionId } = this.store(ops, undefined, by, [rev]);
    this.supersede(rev.revisionId, [revisionId], by);
    return this.told();
  }
  /** A note put on one's own suggestion in the review list: it is the same under a new number. */
  noted(replacement: string): this {
    const rev = this.revisions.find(
      (one) => isChangingRevision(one) && one.sourceOps[0]!.replacement === replacement,
    )!;
    const { revisionId } = this.store([...rev.sourceOps], undefined, ANA, [rev]);
    this.supersede(rev.revisionId, [revisionId]);
    return this.told();
  }
  /** Someone else changes the file; core moves the open suggestions to their words. */
  others = (...changes: [string, string][]): this => this.changed(...changes).reloaded();
  /** The same, and the view has not heard of it yet. */
  changed(...changes: [string, string][]): this {
    this.saved = changes.reduce((text, [words, by]) => {
      expect(text).toContain(words);
      return text.replace(words, by);
    }, this.saved);
    this.savedByOthers += 1;
    this.move((op) => rebaseOp(this.saved, op).op);
    return this;
  }
  private move(place: (op: SourceOp) => SourceOp | undefined): void {
    this.revisions = this.revisions.map((rev) => {
      if (!isChangingRevision(rev)) return rev;
      const ops = rev.sourceOps.map(place);
      return ops.every((op) => op !== undefined)
        ? { ...rev, status: 'pending', sourceOps: ops }
        : { ...rev, status: 'conflicting' };
    });
  }
  /** The view is told the file as it is saved. */
  reloaded = (): this => this.retold().told();
  /** The same while another mode is chosen: Suggesting hears of it when it is `reopened`. */
  retold(): this {
    this.source = this.saved;
    this.changesByOthers = this.savedByOthers;
    this.texts.set(sha256Pure(this.source), this.source);
    return this;
  }
  /** The person changes the file in Editing, or in Source. */
  editedHere(...changes: [string, string][]): this {
    this.changed(...changes);
    this.savedByOthers -= 1;
    return this.retold();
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
    return out.join('').replaceAll('+}{+', '').replaceAll('-][-', '');
  }
  /**
   * `text` as its changes are coloured (KF D132): an agent's words as `[-@…-]` and `{+@…+}`, and
   * words one took out of another's, struck where they were, as `(-…-)`.
   */
  get colored(): string {
    const { doc } = this.state;
    const drawn = writerDecorations(doc, this.shown.written(doc), {
      me: ANA,
      firstWriterOf: (id) => {
        const rev = this.revisions.find((one) => one.revisionId === id);
        return rev && writersOf(rev)[0];
      },
      showTakenOut: true,
    }) as unknown as Array<{
      from: number;
      to: number;
      spec: { key?: string };
      type: { attrs?: { class: string } };
    }>;
    const parts: Array<{ kind: string; words: string }> = [];
    const add = (kind: string, words: string) => {
      const last = parts.at(-1);
      if (last?.kind === kind && kind !== 'gone') last.words += words;
      else parts.push({ kind, words });
    };
    const takenOut = (at: number) => {
      for (const { from, spec } of drawn) {
        if (from === at && spec.key) add('gone', spec.key.replace(/^gone-\d+-\d+-/, ''));
      }
    };
    doc.descendants((node, pos) => {
      if (!node.isInline) return;
      const has = (name: string) => node.marks.some((mark) => mark.type.name === name);
      const kind = has('pending_delete') ? 'del' : has('pending_insert') ? 'ins' : 'same';
      const letters = node.isText ? [...node.text!] : [String(node.attrs.raw ?? '')];
      letters.forEach((letter, i) => {
        const at = pos + i;
        takenOut(at);
        const isAgents = drawn.some(
          ({ from, to, type }) => from <= at && at < to && type.attrs?.class === 'ptx-by-agent',
        );
        add(kind !== 'same' && isAgents ? `${kind}@` : kind, letter);
      });
      if (!doc.nodeAt(pos + node.nodeSize)?.isInline) takenOut(pos + node.nodeSize);
    });
    const sign: Record<string, (words: string) => string> = {
      same: (words) => words,
      del: (words) => `[-${words}-]`,
      'del@': (words) => `[-@${words}-]`,
      ins: (words) => `{+${words}+}`,
      'ins@': (words) => `{+@${words}+}`,
      gone: (words) => `(-${words}-)`,
    };
    return parts.map(({ kind, words }) => sign[kind]!(words)).join('');
  }
  /** The words of each paragraph shown, but for those struck. */
  get paragraphs(): string[] {
    const all: string[] = [];
    this.state.doc.descendants((node) => {
      if (!node.isTextblock) return true;
      let words = '';
      node.forEach((child) => {
        if (!child.marks.some((mark) => mark.type.name === 'pending_delete'))
          words += child.text ?? '';
      });
      all.push(words);
      return false;
    });
    return all;
  }
  /** What is drawn over the text, one core could not follow, with the letters around it. */
  get over(): string {
    return this.shown
      .toDraw()
      .filter((rev) => isChangingRevision(rev) && !this.shown.inText.has(rev.revisionId))
      .flatMap((rev) => rev.sourceOps)
      .map(({ from, to, expectedOriginal, replacement }) => {
        expect(this.source.slice(from, to)).toBe(expectedOriginal);
        const around = [
          this.source.slice(Math.max(0, from - 4), from),
          this.source.slice(to, to + 4),
        ];
        return `${around[0]}[-${expectedOriginal}-]{+${replacement}+}${around[1]}`;
      })
      .join(' / ');
  }
  pending(): SourceOp[] {
    return this.revisions
      .filter((rev) => rev.status === 'pending' || rev.status === 'conflicting')
      .flatMap((rev) => rev.sourceOps);
  }
  open(): string[] {
    return this.pending().map((op) => `${op.expectedOriginal} > ${op.replacement}`);
  }
}
