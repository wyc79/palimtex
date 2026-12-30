/**
 * The rules of the one place in the middle (no DOM, tested): a paper is shown as its Document,
 * its PDF or its Source, one at a time; other views stay open behind the one shown, up to a
 * limit; a view opened for the person to look at later does not take the place of theirs.
 */
import { PAPER_VIEWS, type PaperView } from '../shared/paper-views.js';
import type { GroupTarget, TabKind, UriDto } from '../shared/protocol.js';
import { baseName, count } from './labels.js';

export const DOCUMENT_VIEW_TYPE = 'palimtex.documentView';
/** The project's PDF View (a `.pdf` opened from disk is `palimtex.pdfView`, its own file). */
export const PDF_PANEL_TYPE = 'palimtex.pdfPanel';

export interface ViewInfo {
  kind: TabKind;
  viewType?: string;
  uri?: UriDto;
}

/** Which of the paper's three views this is; undefined for anything else (Settings, a .bib). */
export function paperViewOf(view: ViewInfo | undefined): PaperView | undefined {
  if (!view) return undefined;
  if (view.kind === 'customEditor')
    return view.viewType === DOCUMENT_VIEW_TYPE ? 'document' : undefined;
  if (view.kind === 'webviewPanel') return view.viewType === PDF_PANEL_TYPE ? 'pdf' : undefined;
  if (view.kind === 'keptText') return undefined;
  return /\.tex$/i.test(view.uri?.path ?? '') ? 'source' : undefined;
}

/**
 * Whether a view asked for stays behind the one shown: VS Code would open it beside (or only
 * reveal it in its own group) without taking the focus, as after an agent's changes.
 */
export function staysBehind(
  target: GroupTarget | undefined,
  preserveFocus: boolean,
  somethingShown: boolean,
): boolean {
  return somethingShown && preserveFocus && (target === undefined || target === 'beside');
}

/** What the switch's dot for a paper view stands for: the newest opened there and not looked at. */
export function waitingView<T extends ViewInfo & { unseen: boolean; shownAt: number }>(
  views: readonly T[],
  kind: PaperView,
): T | undefined {
  return views
    .filter((view) => view.unseen && paperViewOf(view) === kind)
    .sort((a, b) => b.shownAt - a.shownAt)[0];
}

/** Views kept open behind the one shown. */
export const VIEWS_KEPT = 8;

/**
 * The views to close when more than `keep` are open: the longest unseen first, never the one
 * shown, one with unsaved changes or one not looked at yet, nor a panel (it cannot be reopened
 * where it was).
 */
export function viewsToClose<
  T extends { kind: TabKind; dirty: boolean; unseen: boolean; shownAt: number },
>(views: readonly T[], shown: T | undefined, keep = VIEWS_KEPT): T[] {
  const spare = views.length - keep;
  if (spare <= 0) return [];
  return views
    .filter((view) => view !== shown && !view.dirty && !view.unseen && view.kind !== 'webviewPanel')
    .sort((a, b) => a.shownAt - b.shownAt)
    .slice(0, spare);
}

/** What a paper's window opens on: one of its files, in one view. */
export interface LastView {
  view: PaperView;
  uri: UriDto;
}

/**
 * The view a paper was last in, as this version saves it or as the tabs an earlier version
 * saved (groups of `{ uri, viewType, active }`: the active .tex tab of the first group).
 */
export function savedView(saved: unknown): LastView | undefined {
  if (Array.isArray(saved)) {
    const tabs = saved.flat().filter(isTexTab);
    const tab = tabs.find((candidate) => candidate.active) ?? tabs[0];
    return tab && { view: tab.viewType === 'default' ? 'source' : 'document', uri: tab.uri };
  }
  if (!saved || typeof saved !== 'object') return undefined;
  const { view, uri } = saved as Partial<LastView>;
  return PAPER_VIEWS.some((known) => known.id === view) && isTexUri(uri)
    ? { view: view!, uri }
    : undefined;
}

function isTexUri(uri: unknown): uri is UriDto {
  const path = (uri as Partial<UriDto> | undefined)?.path;
  return typeof path === 'string' && /\.tex$/i.test(path);
}

function isTexTab(tab: unknown): tab is { uri: UriDto; viewType?: string; active?: boolean } {
  return isTexUri((tab as { uri?: unknown } | null)?.uri);
}

/**
 * A view's name in the header and the window's title: a file by its name, the PDF without its
 * "PDF:" and its build's record number (KF D91).
 */
export function viewName(label: string): string {
  return label.replace(/^PDF:\s*(.*?)(?: · BLD-\d+)?$/, '$1').replace(/^PalimTeX:?\s+(?=\S)/, '');
}

/** What a sign says of this window's files (KF D199). */
export type SavedState = 'saved' | 'unsaved';

/** What the signs go by. `isTitleShown`: the left side, with the paper's title, is in sight. */
export interface FilesOfWindow {
  hasPaper: boolean;
  unsaved: readonly UriDto[];
  isTitleShown: boolean;
}

/** The sign beside the paper's title (KF D199), of all its files; none without a paper. */
export function titleSavedState(window: FilesOfWindow): SavedState | undefined {
  if (!window.hasPaper || !window.isTitleShown) return undefined;
  return window.unsaved.length === 0 ? 'saved' : 'unsaved';
}

/**
 * The sign beside the name of what is shown (KF D199): `unsaved` is the file shown; `saved` is the
 * whole paper, so it is here only while the paper's title is not in sight. There is none without a
 * paper, nor while only files behind the view shown are unsaved: `unsavedElsewhere` names those.
 */
export function savedState(
  window: FilesOfWindow & { shown: UriDto | undefined },
): SavedState | undefined {
  const { hasPaper, shown, unsaved, isTitleShown } = window;
  if (!hasPaper) return undefined;
  if (unsaved.length === 0) return isTitleShown ? undefined : 'saved';
  return unsaved.some((uri) => uri.path === shown?.path) ? 'unsaved' : undefined;
}

/** What the header says of unsaved text behind the view shown (KF D133); '' when there is none. */
export function unsavedElsewhere(shown: UriDto | undefined, unsaved: readonly UriDto[]): string {
  const others = unsaved.filter((uri) => uri.path !== shown?.path);
  if (others.length > 1) return `${count(others.length, 'file')} not saved`;
  return others[0] ? `${baseName(others[0].path)} not saved` : '';
}
