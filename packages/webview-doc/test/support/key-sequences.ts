/**
 * Proposal F: deterministic Document View key-sequence runner, invented corpus, and baseline
 * comparison helpers for Editing and Suggesting modes across host-reply timings.
 */
import * as fs from 'node:fs';
import { Fragment, Slice } from 'prosemirror-model';
import { type EditorState, NodeSelection, type Plugin, TextSelection } from 'prosemirror-state';
import {
  EditHistory,
  type TextChange,
  applyOps,
  applyTextChanges,
  textChanges,
} from '@palimtex/core/browser';
import {
  CommandCompositionController,
  commandCompositionPluginKey,
  createCommandCompositionPlugin,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from '@palimtex/webview-doc';
import { dollarSign, paragraphAfterCard } from '../../src/editing.js';
import {
  changesMade,
  endOfChanges,
  hadLoneDollar,
  othersText,
  textOfPage,
} from '../../src/redrawn.js';
import { palimtexSchema } from '../../src/schema.js';
import { Page } from './editing.js';
import { Suggesting } from './suggesting.js';

export type Mode = 'editing' | 'suggesting';
export type Timing = 'every' | 'end' | 'coauthor';

export interface PaperFixture {
  readonly source: string;
  readonly coauthor: readonly [string, string];
}

export const CORPUS: Record<string, PaperFixture> = {
  plain: {
    source: [
      'The slow kettle boiled over at noon.',
      '',
      'Every station was timed twice by one clerk.',
      '',
      'Nobody saw the empty bench outside.',
      '',
    ].join('\n'),
    coauthor: ['empty bench outside', 'quiet bench outside'],
  },
  heading: {
    source: [
      '\\section{Boiling water}\\label{sec:boiling}',
      'Steam rose quickly above the copper spout.',
      '',
      '\\subsection{Cooling}',
      'Two ceramic cups waited on the tray.',
      '',
    ].join('\n'),
    coauthor: ['ceramic cups', 'painted cups'],
  },
  list: {
    source: [
      'Morning notes on tea.',
      '',
      '\\begin{itemize}',
      '  \\item First kettle at $t = 2$ minutes.',
      '  \\item Second pot with \\textbf{warm} water.',
      '\\end{itemize}',
      '',
      '\\begin{enumerate}',
      '  \\item Rinse the strainer once.',
      '  \\item Pour into two small mugs.',
      '\\end{enumerate}',
      '',
      'All timers stopped cleanly.',
      '',
    ].join('\n'),
    coauthor: ['stopped cleanly', 'stopped together'],
  },
  formats: {
    source: [
      'The \\textbf{heavy \\emph{brass} kettle} hummed softly, \\underline{while steam curled}.',
      '',
      'A \\emph{thin} \\textbf{linen} cloth covered the tray.',
      '',
      'Later notes were filed calmly.',
      '',
    ].join('\n'),
    coauthor: ['filed calmly', 'filed neatly'],
  },
  math: {
    source: [
      'Opening words of $t = 4$ pots, and $x$ on the stove.',
      '',
      '$$E = mc^2$$',
      '',
      '\\begin{equation}',
      '  q = 2t + 1',
      '\\end{equation}',
      '',
      'Final check on the shelf.',
      '',
    ].join('\n'),
    coauthor: ['on the shelf', 'by the window'],
  },
  citations: {
    source: [
      'We use \\LaTeX\\ and bare \\LaTeX to write, see~\\cite{amber2020kettle} and Sec.~\\ref{sec:notes}.',
      '',
      'Line one\\\\',
      'line two follows.',
      '',
      'Extra mugs stood nearby.',
      '',
    ].join('\n'),
    coauthor: ['stood nearby', 'waited nearby'],
  },
  figure: {
    source: [
      'Opening text.',
      '\\begin{figure}',
      '  \\includegraphics{kettle}',
      '  \\caption{A \\emph{copper} kettle.}',
      '\\end{figure}',
      'More text.',
      '',
      '\\begin{figure}',
      '  \\includegraphics{tray}',
      '  \\caption{Two porcelain cups.}',
      '\\end{figure}',
      '',
      'Quiet tail line.',
      '',
    ].join('\n'),
    coauthor: ['porcelain cups', 'ceramic cups'],
  },
  table: {
    source: [
      'Summary of trials.',
      '',
      '\\begin{table}',
      '  \\begin{tabular}{ll}',
      '    Pot & Time \\\\',
      '    Copper & 4 \\\\',
      '  \\end{tabular}',
      '  \\caption{Trial durations.}',
      '\\end{table}',
      '',
      'Closing note here.',
      '',
    ].join('\n'),
    coauthor: ['Closing note here', 'Closing note now'],
  },
  preamble: {
    source: [
      '\\documentclass{article}',
      '\\usepackage{amsmath}',
      '\\begin{document}',
      'One pot boiled on the stove.',
      '',
      'Two cups rested beside it.',
      '\\end{document}',
      '',
    ].join('\n'),
    coauthor: ['beside it', 'near it'],
  },
};

export type Step =
  | { at: string; end?: boolean }
  | { sel: string; len?: number }
  | { across: readonly [string, string] }
  | { spot: number; len?: number }
  | { down: true }
  | { choose: number }
  | { all: true }
  | { type: string }
  | { paste: string }
  | { pasteCaption: string }
  | { enter: true }
  | { back: true }
  | { del: true }
  | { optBack: true }
  | { cmdBack: true }
  | { bold: true }
  | { italic: true }
  | { underline: true }
  | { undo: true }
  | { redo: true }
  | { escape: true }
  | { blur: true }
  | { reopen: true }
  | { agent: ReadonlyArray<readonly [string, string]> }
  | { agentAfter: readonly [string, string] }
  | { coauthor: readonly [string, string] };

export interface SequenceSpec {
  readonly id: string;
  readonly mode: Mode;
  readonly paper: keyof typeof CORPUS;
  readonly timing: Timing;
  readonly steps: readonly Step[];
}

export interface SequenceOutcome {
  readonly id: string;
  readonly mode: Mode;
  readonly paper: string;
  readonly timing: Timing;
  readonly keys: string;
  readonly text: string;
  readonly source?: string;
  readonly ops?: readonly string[];
  readonly over?: string;
  readonly refused?: number;
  readonly settled?: readonly string[];
  readonly error?: string;
}

export interface BaselineFile {
  readonly version: 1;
  readonly sequences: readonly SequenceOutcome[];
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function formatSteps(steps: readonly Step[]): string {
  return steps
    .map((step) => {
      if ('at' in step)
        return `${step.end === false ? 'before' : 'after'}(${JSON.stringify(step.at)})`;
      if ('sel' in step) return `sel(${JSON.stringify(step.sel)}${step.len ? `,${step.len}` : ''})`;
      if ('across' in step)
        return `across(${JSON.stringify(step.across[0])},${JSON.stringify(step.across[1])})`;
      if ('spot' in step) return `spot(${step.spot}${step.len ? `,${step.len}` : ''})`;
      if ('down' in step) return 'down';
      if ('choose' in step) return `choose(${step.choose})`;
      if ('all' in step) return '⌘A';
      if ('type' in step) return `type(${JSON.stringify(step.type)})`;
      if ('paste' in step) return `paste(${JSON.stringify(step.paste)})`;
      if ('pasteCaption' in step) return `pasteCaption(${JSON.stringify(step.pasteCaption)})`;
      if ('enter' in step) return 'Enter';
      if ('back' in step) return '⌫';
      if ('del' in step) return '⌦';
      if ('optBack' in step) return '⌥⌫';
      if ('cmdBack' in step) return '⌘⌫';
      if ('bold' in step) return '⌘B';
      if ('italic' in step) return '⌘I';
      if ('underline' in step) return '⌘U';
      if ('undo' in step) return '⌘Z';
      if ('redo' in step) return '⌘⇧Z';
      if ('escape' in step) return 'Esc';
      if ('blur' in step) return 'blur';
      if ('reopen' in step) return 'reopen';
      if ('agent' in step) return `agent(${step.agent.length})`;
      if ('agentAfter' in step) return `agentAfter(${JSON.stringify(step.agentAfter[0])})`;
      return `coauthor(${JSON.stringify(step.coauthor[0])})`;
    })
    .join(' ');
}

/** Headless CommandComposition adapter mirroring `webview.ts` without DOM. */
function createCommandBridge(
  mode: Mode,
  getState: () => EditorState,
  dispatch: (tr: ReturnType<EditorState['tr']['insertText']>) => void,
  getSource: () => string,
): {
  plugin: () => Plugin;
  escape: () => void;
  pause: () => (() => void) | undefined;
  end: (isTypedOn?: boolean) => void;
} {
  const controller = new CommandCompositionController({
    mode,
    packages: {
      packages: ['amsmath'],
      citationPackage: 'natbib',
      citationStyle: 'author-year',
    },
  });

  const setPreedit = (active: boolean, pmFrom: number, query: string) => {
    dispatch(getState().tr.setMeta(commandCompositionPluginKey, { active, pmFrom, query }));
  };

  const cancel = () => {
    controller.cancel();
    setPreedit(false, 0, '');
  };

  const end = (isTypedOn = false) => {
    const { stage, anchor, query } = controller.getState();
    if (stage !== 'composing' || !anchor) return;
    cancel();
    const state = getState();
    const isOverWords = !state.selection.empty && !(state.selection instanceof NodeSelection);
    if (!isTypedOn && (query === '' || isOverWords)) return;
    const room = paragraphAfterCard(state);
    if (room) dispatch(room);
    dispatch(getState().tr.insertText(`\\${query}`));
  };

  const startAt = (from: number, to: number) => {
    const state = getState();
    const $from = state.doc.resolve(from);
    const parentType = $from.parent.type.name;
    const source = getSource();
    controller.start({
      pmFrom: from,
      pmTo: to,
      sourceFrom: 0,
      sourceTo: 0,
      quote: '',
      prefix: '',
      suffix: '',
      relPath: 'kettle.tex',
      baseSha256: String(source.length),
      hasSelection: to > from,
      atBlockStart: $from.parentOffset === 0,
      insideHeadingOrCaption: parentType === 'heading' || parentType === 'caption_block',
      blockId: 'blk-0',
    });
    setPreedit(true, from, '');
  };

  const onKeyCommand = (
    key: 'type' | 'backspace' | 'up' | 'down' | 'confirm' | 'escape',
    char?: string,
  ) => {
    const st = controller.getState();
    if (st.stage !== 'composing' || !st.anchor) return;
    if (key === 'escape') {
      cancel();
      return;
    }
    if (key === 'backspace') {
      if (st.query.length === 0) {
        cancel();
        return;
      }
      const next = controller.setQuery(st.query.slice(0, -1));
      setPreedit(true, next.anchor!.pmFrom, next.query);
      return;
    }
    if (key === 'type' && char) {
      const next = controller.setQuery(st.query + char);
      setPreedit(true, next.anchor!.pmFrom, next.query);
      return;
    }
    if (key === 'confirm') {
      end(true);
    }
  };

  const pause = (): (() => void) | undefined => {
    const { stage, query } = controller.getState();
    if (stage !== 'composing') return undefined;
    cancel();
    return () => {
      const { from, to } = getState().selection;
      startAt(from, to);
      for (const ch of query) onKeyCommand('type', ch);
    };
  };

  const plugin = () =>
    createCommandCompositionPlugin({
      getMode: () => mode,
      isImeComposing: () => false,
      isActive: () => controller.getState().stage === 'composing',
      isKnown: () => controller.getState().candidates.length > 0,
      onTrigger: ({ from, to }) => startAt(from, to),
      onKeyCommand,
      onEnd: end,
    });

  return { plugin, escape: () => onKeyCommand('escape'), pause, end };
}

function makePasteSlice(text: string): Slice {
  const { paragraph } = palimtexSchema.nodes;
  const parts = text.split('\n\n');
  const nodes = parts.map((line) =>
    paragraph.create(null, line ? palimtexSchema.text(line) : null),
  );
  return new Slice(Fragment.from(nodes), 1, 1);
}

function makeCaptionPasteSlice(text: string): Slice {
  const { caption_block: caption } = palimtexSchema.nodes;
  return new Slice(
    Fragment.from([caption.create(null, text ? palimtexSchema.text(text) : null)]),
    1,
    1,
  );
}

function allCursorSpots(doc: EditorState['doc']): number[] {
  const spots: number[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    spots.push(pos + 1);
    if (node.content.size > 0) {
      spots.push(pos + 1 + Math.floor(node.content.size / 2));
      spots.push(pos + 1 + node.content.size);
    }
  });
  return spots;
}

const isPlacementStep = (step: Step): boolean =>
  'at' in step ||
  'sel' in step ||
  'across' in step ||
  'spot' in step ||
  'down' in step ||
  'choose' in step ||
  'all' in step;

function runEditing(spec: SequenceSpec): SequenceOutcome {
  const paper = CORPUS[spec.paper]!;
  let currentSource = paper.source;
  let sentText: string | null = null;
  let textOfOthers = paper.source;
  let editHistory = new EditHistory();
  let clock = 0;

  const cmd = createCommandBridge(
    'editing',
    () => page.state,
    (tr) => {
      page.state = page.state.apply(tr);
    },
    () => sentText ?? currentSource,
  );
  const page = new Page(paper.source, { nativePlugins: true, extraPlugins: () => [cmd.plugin()] });

  const syncEdit = (typed?: string, isAtEnd = false) => {
    const base = sentText ?? currentSource;
    const changes = changesMade(base, page.text, typed, isAtEnd);
    if (changes.length === 0) return;
    clock += 1000;
    editHistory = editHistory.record(changes, {
      typing: typed !== undefined,
      at: clock,
      before: base,
    });
    sentText = applyTextChanges(base, changes);
  };

  const hostReply = () => {
    const restore = cmd.pause();
    if (sentText !== null) {
      currentSource = sentText;
      sentText = null;
    }
    page.drawn(currentSource);
    restore?.();
  };

  const flushDollar = (hasLeft: boolean) => {
    for (;;) {
      let recorded: TextChange | undefined;
      const isTyped = (at: number, { marks }: { marks: EditorState['doc']['marks'] }) => {
        const base = sentText ?? currentSource;
        const { doc } = page.state.tr.replaceWith(at, at + 1, palimtexSchema.text('\\$', marks));
        const [delta] = textChanges(base, textOfPage(page.proj, doc));
        if (!delta || hadLoneDollar(textOfOthers, base, delta.from)) return false;
        recorded = { from: delta.from, removed: '$', inserted: '\\$' };
        return true;
      };
      const signTr = dollarSign(page.state, hasLeft, (at, node) => isTyped(at, node));
      if (!signTr) break;
      page.state = page.state.apply(signTr);
      if (recorded) {
        editHistory = editHistory.into(recorded);
        sentText = applyTextChanges(sentText ?? currentSource, [recorded]);
      }
    }
  };

  const applyCoauthor = ([find, repl]: readonly [string, string]) => {
    const restore = cmd.pause();
    const base = sentText ?? currentSource;
    const target = base.includes(find) ? base.replace(find, repl) : base;
    const theirs = textChanges(base, target);
    if (theirs.length > 0) {
      editHistory = editHistory.follow(theirs);
      textOfOthers = othersText(textOfOthers, base, theirs);
    }
    sentText = null;
    currentSource = target;
    page.drawn(target);
    restore?.();
  };

  let coauthorPending = spec.timing === 'coauthor';
  const afterKey = () => {
    if (coauthorPending) {
      coauthorPending = false;
      applyCoauthor(paper.coauthor);
    } else if (spec.timing === 'every') {
      hostReply();
    }
  };

  for (const step of spec.steps) {
    if (isPlacementStep(step)) {
      const prevParent = page.state.selection.$head.parent;
      if ('at' in step) page.at(step.at, step.end ?? true);
      else if ('sel' in step) page.select(step.sel, step.len);
      else if ('across' in step) {
        const from = page.at(step.across[0], false).state.selection.from;
        const to = page.at(step.across[1], true).state.selection.to;
        page.state = page.state.apply(
          page.state.tr.setSelection(TextSelection.create(page.state.doc, from, to)),
        );
      } else if ('spot' in step) {
        const spots = allCursorSpots(page.state.doc);
        const pos = spots[step.spot % spots.length]!;
        if (step.len && step.len > 0) {
          const $pos = page.state.doc.resolve(pos);
          const to = Math.min(pos + step.len, $pos.end());
          page.state = page.state.apply(
            page.state.tr.setSelection(TextSelection.create(page.state.doc, pos, to)),
          );
        } else {
          page.cursor(pos);
        }
      } else if ('down' in step) page.down();
      else if ('choose' in step) page.choose(step.choose);
      else if ('all' in step) page.all();

      if (page.state.selection.$head.parent !== prevParent) {
        flushDollar(false);
        if (spec.timing === 'every') hostReply();
      }
      continue;
    }

    if ('escape' in step) {
      cmd.escape();
      continue;
    }
    if ('blur' in step) {
      flushDollar(true);
      if (spec.timing === 'every') hostReply();
      continue;
    }
    if ('reopen' in step) {
      cmd.end(false);
      syncEdit();
      hostReply();
      continue;
    }
    if ('coauthor' in step) {
      syncEdit();
      applyCoauthor(step.coauthor);
      continue;
    }
    if ('agent' in step || 'agentAfter' in step) {
      continue;
    }

    if ('type' in step) {
      for (const ch of step.type) {
        const { $head } = page.state.selection;
        const isAtEnd = $head.parentOffset === $head.parent.content.size;
        page.typeKeys(ch);
        syncEdit(ch, isAtEnd);
        afterKey();
      }
      continue;
    }

    if ('undo' in step || 'redo' in step) {
      const done = editHistory['undo' in step ? 'undo' : 'redo']();
      if (done) {
        editHistory = done.history;
        sentText = applyTextChanges(sentText ?? currentSource, done.changes);
        page.drawn(sentText, { changes: done.changes, to: endOfChanges(done.changes) });
      }
      afterKey();
      continue;
    }

    if ('enter' in step) page.enter();
    else if ('back' in step) page.backspace();
    else if ('del' in step) page.delete();
    else if ('optBack' in step) page.wordBackspace();
    else if ('cmdBack' in step) page.lineBackspace();
    else if ('bold' in step) page.bold();
    else if ('italic' in step) page.italic();
    else if ('underline' in step) page.underline();
    else if ('paste' in step) page.pasteSlice(makePasteSlice(step.paste));
    else if ('pasteCaption' in step) page.pasteSlice(makeCaptionPasteSlice(step.pasteCaption));

    syncEdit();
    afterKey();
  }

  flushDollar(true);
  hostReply();

  // Projection sanity check
  const reprojected = projectLatexToDoc(page.text);
  diffProjectedBlocksToSourceOps(page.text, 'kettle.tex', reprojected, reprojected.doc);

  return {
    id: spec.id,
    mode: spec.mode,
    paper: spec.paper,
    timing: spec.timing,
    keys: formatSteps(spec.steps),
    text: page.text,
  };
}

function runSuggesting(spec: SequenceSpec): SequenceOutcome {
  const paper = CORPUS[spec.paper]!;
  const cmd = createCommandBridge(
    'suggesting',
    () => view.state,
    (tr) =>
      view.run((_, dispatch) => {
        dispatch?.(tr);
        return true;
      }, true),
    () => view.source,
  );
  const view = new Suggesting(paper.source, {
    extraPlugins: () => [cmd.plugin()],
    preserveSelection: true,
  });

  let coauthorPending = spec.timing === 'coauthor';
  const afterKey = () => {
    if (coauthorPending) {
      coauthorPending = false;
      const restore = cmd.pause();
      view.others([...paper.coauthor]);
      restore?.();
    } else if (spec.timing === 'every') {
      view.stored();
    }
  };

  for (const step of spec.steps) {
    if ('at' in step) {
      if (step.end === false) view.before(step.at);
      else view.after(step.at);
      continue;
    }
    if ('sel' in step) {
      if (step.len !== undefined) view.selectFrom(step.sel, step.len);
      else view.select(step.sel);
      continue;
    }
    if ('across' in step) {
      view.across(step.across[0], step.across[1]);
      continue;
    }
    if ('spot' in step) {
      const spots = allCursorSpots(view.state.doc);
      const pos = spots[step.spot % spots.length]!;
      if (step.len && step.len > 0) {
        const $pos = view.state.doc.resolve(pos);
        const to = Math.min(pos + step.len, $pos.end());
        view.state = view.state.apply(
          view.state.tr.setSelection(TextSelection.create(view.state.doc, pos, to)),
        );
      } else {
        view.at(pos);
      }
      continue;
    }
    if ('down' in step) {
      let next: number | undefined;
      view.state.doc.forEach((node, pos) => {
        if (node.isAtom && pos >= view.state.selection.to) next ??= pos;
      });
      if (next !== undefined) {
        view.state = view.state.apply(
          view.state.tr.setSelection(NodeSelection.create(view.state.doc, next)),
        );
      }
      continue;
    }
    if ('choose' in step) {
      view.state = view.state.apply(
        view.state.tr.setSelection(NodeSelection.create(view.state.doc, step.choose)),
      );
      continue;
    }
    if ('all' in step) {
      view.all();
      continue;
    }
    if ('escape' in step) {
      cmd.escape();
      continue;
    }
    if ('blur' in step) {
      view.blur();
      if (spec.timing === 'every') view.stored();
      continue;
    }
    if ('reopen' in step) {
      cmd.end(false);
      view.stored().reopened();
      continue;
    }
    if ('agent' in step) {
      view.arrives(...step.agent.map(([a, b]): [string, string] => [a, b]));
      continue;
    }
    if ('agentAfter' in step) {
      view.arrivesAfter(step.agentAfter[0], step.agentAfter[1]);
      continue;
    }
    if ('coauthor' in step) {
      const restore = cmd.pause();
      view.others([...step.coauthor]);
      restore?.();
      continue;
    }

    if ('type' in step) {
      for (const ch of step.type) {
        view.typeKeys(ch);
        afterKey();
      }
      continue;
    }

    if ('enter' in step) view.enter();
    else if ('back' in step) view.backspace();
    else if ('del' in step) view.delete();
    else if ('optBack' in step) view.wordBackspace();
    else if ('cmdBack' in step) view.lineBackspace();
    else if ('bold' in step) view.bold();
    else if ('italic' in step) view.italic();
    else if ('underline' in step) view.underline();
    else if ('paste' in step) view.pasteSlice(makePasteSlice(step.paste));
    else if ('pasteCaption' in step) view.pasteSlice(makeCaptionPasteSlice(step.pasteCaption));
    else if ('undo' in step) view.undo();
    else if ('redo' in step) view.redo();

    afterKey();
  }

  view.blur().stored();
  const pending = view.pending();
  const accepted = applyOps(view.source, pending);
  // Projection sanity check on accepted text
  const reprojected = projectLatexToDoc(accepted);
  diffProjectedBlocksToSourceOps(accepted, 'kettle.tex', reprojected, reprojected.doc);

  const ops = pending.map(
    (op) => `${op.kind}@${op.from}-${op.to}:${op.expectedOriginal}=>${op.replacement}`,
  );

  return {
    id: spec.id,
    mode: spec.mode,
    paper: spec.paper,
    timing: spec.timing,
    keys: formatSteps(spec.steps),
    text: accepted,
    ...(view.source !== paper.source ? { source: view.source } : {}),
    ops,
    ...(view.over ? { over: view.over } : {}),
    ...(view.refused > 0 ? { refused: view.refused } : {}),
    ...(view.settled.length > 0 ? { settled: view.settled } : {}),
  };
}

export function runSequence(spec: SequenceSpec): SequenceOutcome {
  try {
    return spec.mode === 'editing' ? runEditing(spec) : runSuggesting(spec);
  } catch (err) {
    const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const message = raw.replace(/\bOP-[0-9a-f]+\b/g, 'OP-*');
    return {
      id: spec.id,
      mode: spec.mode,
      paper: spec.paper,
      timing: spec.timing,
      keys: formatSteps(spec.steps),
      text: '',
      error: message,
    };
  }
}

function buildCuratedBase(): ReadonlyArray<{
  readonly name: string;
  readonly paper: keyof typeof CORPUS;
  readonly modes: readonly Mode[];
  readonly steps: readonly Step[];
}> {
  return [
    {
      name: 'plain-word-line-undo',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'boiled', end: true },
        { type: ' fast' },
        { optBack: true },
        { type: ' gently' },
        { enter: true },
        { type: 'Added line.' },
        { cmdBack: true },
        { undo: true },
        { undo: true },
        { redo: true },
      ],
    },
    {
      name: 'heading-enter-next-line',
      paper: 'heading',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'Boiling water', end: true },
        { enter: true },
        { type: 'First sentence.' },
        { back: true },
        { undo: true },
        { redo: true },
      ],
    },
    {
      name: 'list-split-delete-undo',
      paper: 'list',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'minutes.', end: true },
        { enter: true },
        { type: 'Extra step.' },
        { optBack: true },
        { at: 'warm', end: false },
        { del: true },
        { undo: true },
      ],
    },
    {
      name: 'preamble-end-protected',
      paper: 'preamble',
      modes: ['editing', 'suggesting'],
      steps: [
        { choose: 0 },
        { back: true },
        { del: true },
        { optBack: true },
        { cmdBack: true },
        { all: true },
        { back: true },
        { type: 'Fresh line.' },
      ],
    },
    {
      name: 'formats-bold-italic-underline',
      paper: 'formats',
      modes: ['editing', 'suggesting'],
      steps: [
        { sel: 'softly' },
        { bold: true },
        { italic: true },
        { underline: true },
        { at: 'brass', end: true },
        { type: ' hot' },
        { undo: true },
      ],
    },
    {
      name: 'formats-after-backslash-space',
      paper: 'citations',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'and bare', end: false },
        { bold: true },
        { type: 'red' },
        { italic: true },
        { type: 'cup' },
        { underline: true },
        { type: 'lid' },
      ],
    },
    {
      name: 'cmd-latex-menu-space',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [{ at: 'noon.', end: true }, { type: ' We use \\LaTeX to write, and that is all.' }],
    },
    {
      name: 'cmd-underline-rule-plain',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [{ at: 'noon.', end: true }, { type: ' Hot \\underline{red cup} and on.' }],
    },
    {
      name: 'cmd-underline-rule-list',
      paper: 'list',
      modes: ['editing', 'suggesting'],
      steps: [{ at: 'minutes.', end: true }, { type: ' Hot \\underline{red cup} and on.' }],
    },
    {
      name: 'cmd-underline-rule-bold',
      paper: 'formats',
      modes: ['editing', 'suggesting'],
      steps: [{ at: 'heavy', end: true }, { type: ' Hot \\underline{red cup} and on.' }],
    },
    {
      name: 'cmd-cite-and-escape',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'clerk.', end: true },
        { type: ' As \\cite{amber2020kettle} says it. \\foot' },
        { escape: true },
        { type: ' Next.' },
      ],
    },
    {
      name: 'bare-latex-letter',
      paper: 'citations',
      modes: ['editing', 'suggesting'],
      steps: [{ at: ' to write', end: false }, { type: 'xy' }, { undo: true }],
    },
    {
      name: 'dollar-beside-formula-leave',
      paper: 'math',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'words', end: true },
        { type: ' $5' },
        { at: 'Final', end: false },
        { type: 'Done. ' },
      ],
    },
    {
      name: 'dollar-pair-and-lone',
      paper: 'math',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'stove.', end: false },
        { type: '$5 or $6 ' },
        { at: 'Final', end: false },
        { type: '$9 ' },
        { blur: true },
      ],
    },
    {
      name: 'special-chars-plain',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [{ at: 'noon.', end: true }, { type: ' & # _ ^ 5%' }, { undo: true }, { redo: true }],
    },
    {
      name: 'special-chars-heading-caption',
      paper: 'figure',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'copper', end: true },
        { type: ' & # _ ^' },
        { at: 'Opening text.', end: true },
        { type: ' a_1^2 & #1' },
      ],
    },
    {
      name: 'special-chars-list-heading',
      paper: 'list',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'water.', end: false },
        { type: ' & # _ ^ ' },
        { at: 'Morning', end: true },
        { type: ' _a^2 & #b' },
      ],
    },
    {
      name: 'paste-plain-paragraphs',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'noon.', end: true },
        { paste: 'First pasted.\n\nSecond pasted.' },
        { undo: true },
      ],
    },
    {
      name: 'paste-caption-text',
      paper: 'figure',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'Quiet tail line.', end: true },
        { enter: true },
        { pasteCaption: 'A copper kettle.' },
        { sel: 'Quiet tail line.' },
        { pasteCaption: 'Replaced tail.' },
      ],
    },
    {
      name: 'figure-delete-tight-typing',
      paper: 'figure',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'Opening text.', end: true },
        { down: true },
        { back: true },
        { type: 'New words. ' },
        { undo: true },
      ],
    },
    {
      name: 'table-delete-and-chosen-card',
      paper: 'table',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'trials.', end: true },
        { down: true },
        { back: true },
        { type: 'abc' },
        { undo: true },
      ],
    },
    {
      name: 'chosen-equation-and-postamble',
      paper: 'preamble',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'beside it.', end: true },
        { down: true },
        { type: 'Tail note.' },
        { enter: true },
        { type: 'Second.' },
      ],
    },
    {
      name: 'join-paragraphs-type-undo',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'The slow', end: false },
        { type: 'q' },
        { at: 'Every', end: false },
        { back: true },
        { at: 'q', end: false },
        { type: 'x y' },
        { undo: true },
        { redo: true },
      ],
    },
    {
      name: 'join-three-paragraphs-bold-undo',
      paper: 'plain',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'Every', end: false },
        { back: true },
        { at: 'Nobody', end: false },
        { back: true },
        { across: ['noon.', 'Every'] },
        { bold: true },
        { at: 'Every', end: false },
        { type: 'x y' },
        { undo: true },
      ],
    },
    {
      name: 'join-with-agent-bold-undo',
      paper: 'plain',
      modes: ['suggesting'],
      steps: [
        { agent: [['timed twice', 'counted once']] },
        { at: 'Every', end: false },
        { back: true },
        { across: ['noon.', 'Every'] },
        { bold: true },
        { reopen: true },
        { at: 'boiled', end: true },
        { type: ' slowly' },
        { undo: true },
      ],
    },
    {
      name: 'join-paragraph-to-list-undo',
      paper: 'list',
      modes: ['editing', 'suggesting'],
      steps: [
        { at: 'All timers', end: false },
        { back: true },
        { at: 'stopped', end: false },
        { type: 'x ' },
        { undo: true },
        { redo: true },
      ],
    },
  ];
}

export function buildAllSequences(): SequenceSpec[] {
  const specs: SequenceSpec[] = [];
  const timings: readonly Timing[] = ['every', 'end', 'coauthor'];

  for (const item of buildCuratedBase()) {
    for (const mode of item.modes) {
      for (const timing of timings) {
        specs.push({
          id: `${mode[0]!.toUpperCase()}-cur-${item.name}-${timing}`,
          mode,
          paper: item.paper,
          timing,
          steps: item.steps,
        });
      }
    }
  }

  // Deterministic seeded sequences across every paper, mode, and timing
  const rand = mulberry32(20261228);
  const paperNames = Object.keys(CORPUS) as Array<keyof typeof CORPUS>;
  const modes: readonly Mode[] = ['editing', 'suggesting'];
  const snippets = ['a', 'x ', ' $5', ' & #', ' _^', ' \\LaTeX ', ' 5%', ' \\underline{cup} on'];

  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
  const SEQS_PER_CELL = 25; // 9 papers * 2 modes * 3 timings * 25 = 1,350 seeded runs

  for (const mode of modes) {
    for (const paper of paperNames) {
      for (const timing of timings) {
        for (let n = 0; n < SEQS_PER_CELL; n++) {
          const steps: Step[] = [{ spot: Math.floor(rand() * 100), len: rand() < 0.2 ? 3 : 0 }];
          const len = 4 + Math.floor(rand() * 7);
          for (let k = 0; k < len; k++) {
            const roll = rand();
            if (roll < 0.34) steps.push({ type: pick(snippets) });
            else if (roll < 0.44) steps.push({ back: true });
            else if (roll < 0.51) steps.push({ del: true });
            else if (roll < 0.56) steps.push({ optBack: true });
            else if (roll < 0.6) steps.push({ cmdBack: true });
            else if (roll < 0.68) steps.push({ enter: true });
            else if (roll < 0.74) steps.push({ bold: true });
            else if (roll < 0.78) steps.push({ italic: true });
            else if (roll < 0.82) steps.push({ underline: true });
            else if (roll < 0.88) steps.push({ undo: true });
            else if (roll < 0.91) steps.push({ redo: true });
            else if (roll < 0.95)
              steps.push({ spot: Math.floor(rand() * 100), len: rand() < 0.25 ? 2 : 0 });
            else if (roll < 0.98) steps.push({ paste: 'Pasted note.' });
            else steps.push({ down: true });
          }
          specs.push({
            id: `${mode[0]!.toUpperCase()}-rnd-${paper}-${timing}-${String(n + 1).padStart(2, '0')}`,
            mode,
            paper,
            timing,
            steps,
          });
        }
      }
    }
  }

  return specs;
}

export interface SequenceDiff {
  readonly id: string;
  readonly mode: Mode;
  readonly paper: string;
  readonly timing: Timing;
  readonly keys: string;
  readonly baseline: string;
  readonly actual: string;
}

function summarizeOutcome(o: SequenceOutcome | undefined): string {
  if (!o) return '<missing>';
  if (o.error) return `ERROR(${o.error})`;
  const parts = [`text=${JSON.stringify(o.text)}`];
  if (o.source !== undefined) parts.push(`source=${JSON.stringify(o.source)}`);
  if (o.ops !== undefined) parts.push(`ops=${JSON.stringify(o.ops)}`);
  if (o.over) parts.push(`over=${JSON.stringify(o.over)}`);
  if (o.refused) parts.push(`refused=${o.refused}`);
  if (o.settled) parts.push(`settled=${JSON.stringify(o.settled)}`);
  return parts.join(' ');
}

export function compareOutcomes(
  baseline: readonly SequenceOutcome[],
  actual: readonly SequenceOutcome[],
): SequenceDiff[] {
  const byId = new Map(baseline.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const diffs: SequenceDiff[] = [];

  for (const act of actual) {
    seen.add(act.id);
    const base = byId.get(act.id);
    if (JSON.stringify(base) !== JSON.stringify(act)) {
      diffs.push({
        id: act.id,
        mode: act.mode,
        paper: act.paper,
        timing: act.timing,
        keys: act.keys,
        baseline: summarizeOutcome(base),
        actual: summarizeOutcome(act),
      });
    }
  }

  for (const base of baseline) {
    if (!seen.has(base.id)) {
      diffs.push({
        id: base.id,
        mode: base.mode,
        paper: base.paper,
        timing: base.timing,
        keys: base.keys,
        baseline: summarizeOutcome(base),
        actual: '<removed>',
      });
    }
  }

  return diffs;
}

export function formatDiffReport(diffs: readonly SequenceDiff[], limit = 20): string {
  const shown = diffs.slice(0, limit);
  const lines = [
    `${diffs.length} key-sequence outcome(s) differ from baseline (showing ${shown.length}):`,
  ];
  for (const d of shown) {
    lines.push(
      `  [${d.id}] mode=${d.mode} paper=${d.paper} timing=${d.timing}`,
      `    keys:     ${d.keys}`,
      `    baseline: ${d.baseline}`,
      `    actual:   ${d.actual}`,
    );
  }
  if (diffs.length > limit) {
    lines.push(`  ...and ${diffs.length - limit} more.`);
  }
  return lines.join('\n');
}

export function loadBaseline(filePath: string): BaselineFile {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as BaselineFile;
}

export async function writeBaseline(filePath: string, data: BaselineFile): Promise<void> {
  const raw = `${JSON.stringify(data, null, 2)}\n`;
  let formatted = raw;
  try {
    const prettier = await import('prettier');
    const cfg = await prettier.resolveConfig(filePath);
    formatted = await prettier.format(raw, { ...cfg, filepath: filePath });
  } catch {
    // Fallback to raw JSON if prettier is unavailable
  }
  fs.writeFileSync(filePath, formatted, 'utf8');
}
