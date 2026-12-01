/** Messages between the PalimTeX Settings page and the extension host. */

export type DocumentRoleChoice = 'main' | 'supplement' | 'none';
export type PdfHistoryChoice = 'archive' | 'latest-only';

export interface SettingsDocumentRow {
  /** Project-relative `.tex` path. */
  path: string;
  role: DocumentRoleChoice;
  history: PdfHistoryChoice;
  /** `.bib` files connected to this document. */
  bib: string[];
  /** The project's primary document (the first main one). */
  primary: boolean;
  /** Why an untracked file was not suggested (e.g. "backup or archive folder"). */
  note?: string;
}

export interface SettingsState {
  projectName: string;
  documents: SettingsDocumentRow[];
  /** Project-relative render folder. */
  renderDir: string;
  archive: {
    recentBuilds: number;
    /** One Original PDF per day, for PDFs built before daily text versions (CLI only now). */
    dailyCanonicalDays: number;
    /** Days each document keeps its daily text versions. */
    dailyTextVersionDays: number;
    cleanup: 'automatic' | 'manual';
    keptBuilds: number;
    keptBytes: number;
    removableBuilds: number;
    removableBytes: number;
  };
  /** Chosen when the project was set up. */
  fixed: { historyMode: 'per-user' | 'single'; gitPolicy: string };
  personal: {
    authorName: string;
    /** Shown when the name is empty: the name used instead. */
    authorFallback: string;
    pdfOpenMode: 'builtin' | 'external';
    autoRefreshProposedPdf: boolean;
    allowShellEscape: boolean;
    /** History storage for projects set up from now on. */
    historyMode: 'per-user' | 'single';
  };
  /** Why the last change was not saved. */
  error?: string;
  /** What the last action did. */
  notice?: string;
}

export type SettingsHostToWebviewMessage = { type: 'settings.state'; state: SettingsState };

export type ArchiveSettingKey =
  'recentBuilds' | 'dailyCanonicalDays' | 'dailyTextVersionDays' | 'cleanup';
export type PersonalSettingKey =
  'authorName' | 'pdfOpenMode' | 'autoRefreshProposedPdf' | 'allowShellEscape' | 'historyMode';

export type SettingsWebviewToHostMessage =
  | { type: 'settings.ready' }
  | { type: 'settings.documentRole'; path: string; role: DocumentRoleChoice }
  | { type: 'settings.documentHistory'; path: string; history: PdfHistoryChoice }
  | { type: 'settings.connectBib'; path: string }
  | { type: 'settings.archive'; key: ArchiveSettingKey; value: number | string }
  | { type: 'settings.cleanUpNow' }
  | { type: 'settings.changeRenderFolder' }
  | { type: 'settings.personal'; key: PersonalSettingKey; value: string | boolean }
  | { type: 'settings.openVsCodeSettings' };
