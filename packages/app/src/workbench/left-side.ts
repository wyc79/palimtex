/**
 * What keeps the left side's list right (KF D125): it is told what changes in the host's documents,
 * when the left side is shown again and where the person is. No DOM, tested.
 */
import {
  WorkbenchMethods,
  type DocUpdatesParams,
  type PaperSpanDto,
  type TabKind,
  type UriDto,
} from '../shared/protocol.js';
import type { PaperView } from '../shared/paper-views.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import type { EditorArea } from './editors.js';
import type { Layout } from './layout.js';
import type { PaperPanel } from './paper-panel.js';
import type { TextEditorView } from './text-editor.js';
import { paperViewOf } from './views.js';

export interface LeftSideDeps {
  rpc: Pick<RpcEndpoint, 'on'>;
  layout: Pick<Layout, 'onDidChangeVisibility'>;
  panel: PaperPanel;
  editors: Pick<EditorArea, 'receive' | 'markDirty'>;
  /** A file's path in the paper's folder; undefined for a file outside it. */
  relPathOf(uri: UriDto): string | undefined;
  readPaper(): void;
}

export function connectLeftSide(deps: LeftSideDeps): void {
  const { rpc, layout, panel, editors, relPathOf, readPaper } = deps;
  rpc.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => {
    // The paper's places first: the editors tell where their cursor is as they take it in.
    const relPath = relPathOf(p.uri);
    if (relPath) panel.edited(relPath, p.edits, p.saved);
    // Undone, given up or reloaded: no change in the folder is sure to have the paper read after it.
    if (p.saved) readPaper();
    editors.receive(p);
  });
  rpc.on(WorkbenchMethods.docDirty, (p: { uri: UriDto; dirty: boolean }) => {
    const relPath = relPathOf(p.uri);
    if (relPath && !p.dirty) panel.saved(relPath);
    editors.markDirty(p.uri, p.dirty);
  });
  layout.onDidChangeVisibility((part, visible) => {
    if (part === 'sidebar' && visible) panel.reveal();
  });
}

/** What is shown in the middle, as far as the list needs it. */
export interface ShownView {
  kind: TabKind;
  viewType?: string;
  uri?: UriDto;
  text?: Pick<TextEditorView, 'cursor' | 'visit'>;
}

/**
 * Mark where the person is. The PDF is of the .tex file last gone to (`place`); Settings or
 * another page is of no place.
 */
export function markWhere(
  panel: PaperPanel,
  view: ShownView | undefined,
  place: UriDto | undefined,
  relPathOf: LeftSideDeps['relPathOf'],
): void {
  const uri = view?.uri ?? (paperViewOf(view) === 'pdf' ? place : undefined);
  if (uri) panel.setActive(relPathOf(uri), view?.text?.cursor(), view?.text?.visit());
  else panel.markPlace(false);
}

/** A place chosen in the list, for a view: the PDF is found by the saved file, not its text now. */
export function placeIn(
  view: PaperView,
  place: PaperSpanDto | undefined,
): { from?: number; to?: number } {
  return (view === 'pdf' && place?.saved) || place || {};
}
