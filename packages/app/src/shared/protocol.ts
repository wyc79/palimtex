/**
 * Messages between the app's three parts: the extension host (utility process running the
 * extension on the app's VS Code API layer), the workbench (the window's page) and the main
 * process. Method names are listed here once; each side imports the parameter types.
 */
import type { Contributions } from './contributions.js';

/** A URI as its parts (vscode-uri's `UriComponents`), the form it crosses a process boundary in. */
export interface UriDto {
  scheme: string;
  authority: string;
  path: string;
  query: string;
  fragment: string;
}

export interface PositionDto {
  line: number;
  character: number;
}

export interface RangeDto {
  start: PositionDto;
  end: PositionDto;
}

/** A selection: `anchor` stays put, `active` is where the cursor is. */
export interface SelectionDto {
  anchor: PositionDto;
  active: PositionDto;
}

// ---------------------------------------------------------------------------------------------
// Tabs and editor groups (the workbench owns them; the host keeps a copy for `tabGroups`).

export type TabKind = 'customEditor' | 'webviewPanel' | 'text' | 'picture' | 'keptText';

export interface TabDto {
  id: string;
  kind: TabKind;
  label: string;
  /** The file shown (custom editors and text editors). */
  uri?: UriDto;
  /** The custom editor or webview panel's view type. */
  viewType?: string;
  dirty?: boolean;
  preview?: boolean;
}

export interface TabsStateDto {
  groups: { tabs: TabDto[]; activeTabId?: string }[];
  activeGroup: number;
  /** Where keyboard focus is, for `when` clauses such as `sideBarFocus`. */
  focus: 'editor' | 'sidebar' | 'panel' | 'explorer' | 'quickInput' | 'none';
}

/** Where a new editor goes: a group index, the active group, or beside it. */
export type GroupTarget = number | 'active' | 'beside';

// ---------------------------------------------------------------------------------------------
// Webviews.

export interface WebviewOptionsDto {
  enableScripts: boolean;
  retainContextWhenHidden: boolean;
  enableFindWidget: boolean;
  /** File system paths the webview may load files from. */
  localResourceRoots: string[];
}

export type WebviewPlacement =
  | { kind: 'editor'; group: GroupTarget; preserveFocus: boolean; customEditorUri?: UriDto }
  | { kind: 'view'; viewId: string };

export interface WebviewCreateParams {
  id: string;
  viewType: string;
  title: string;
  options: WebviewOptionsDto;
  placement: WebviewPlacement;
}

export interface WebviewHtmlParams {
  id: string;
  html: string;
  roots: string[];
}

export interface WebviewViewStateParams {
  id: string;
  active: boolean;
  visible: boolean;
  group: number;
}

// ---------------------------------------------------------------------------------------------
// Text editors and documents.

export interface OpenTextParams {
  editorId: string;
  uri: UriDto;
  title: string;
  group: GroupTarget;
  preserveFocus: boolean;
  preview: boolean;
  selection?: SelectionDto;
}

export interface DocAttachResult {
  version: number;
  /** The text as lines (CodeMirror's `Text.toJSON()`), joined by `eol` on disk. */
  lines: string[];
  eol: '\n' | '\r\n';
  dirty: boolean;
  languageId: string;
  /** Why it can only be read, in words for the person. */
  whyReadOnly?: string;
}

/** One `@codemirror/collab` update: its client and the `ChangeSet` as JSON. */
export interface DocUpdateDto {
  clientID: string;
  changes: unknown;
}

export interface DocPushParams {
  uri: UriDto;
  version: number;
  updates: DocUpdateDto[];
}

/** A stretch of a file replaced: its offset in the text before, and the two lengths. */
export interface TextEditDto {
  at: number;
  removed: number;
  added: number;
}

export interface DocUpdatesParams {
  uri: UriDto;
  /** The version before the first of `updates`. */
  version: number;
  updates: DocUpdateDto[];
  /** What each of `updates` replaced, in the file's own offsets (its line endings as they are). */
  edits: TextEditDto[][];
  /** The text was the saved one again after one of them: undone, given up or reloaded. */
  saved: boolean;
  /** Another program gave the file other line endings; the text counts them from here on. */
  eol?: DocAttachResult['eol'];
}

/** Which kept text: its checkpoint, and a document that lists it (in the folder opened). */
export interface KeptTextParams {
  document: string;
  id: string;
}

/** A text kept of one file, as it is read (`KeptTextView`). */
export interface KeptTextDto {
  /** Its file, in the folder opened. */
  file: string;
  /** As it is listed: its file, whose text it is and when. */
  name: string;
  /** The text; `whyReadOnly` says what it is. */
  text: DocAttachResult;
  /** The file's lines as they are here now, saved or not; none: they cannot be read. */
  now?: string[];
  /** Why it cannot be put back, in words for the person. */
  whyNot?: string;
}

/** The text a file has, kept now, and the one to put in its place; or why neither. */
export type KeptBeforePutBack = { before: string[]; after: string[] } | { whyNot: string };

/** Which text a file gets that another program changed under unsaved text here. */
export type WhoseText =
  /** The one here, written over the file. */
  | 'mine'
  /** The file's; what was typed here is dropped. */
  | 'theirs'
  /** Not said: both stay as they are. */
  | 'later';

// ---------------------------------------------------------------------------------------------
// Messages, quick input, progress, output, terminals.

export type Severity = 'info' | 'warning' | 'error';

export interface MessageParams {
  severity: Severity;
  message: string;
  detail?: string;
  items: string[];
  modal: boolean;
  /** The file whose unsaved text it is about: it goes once nothing in that is unsaved. */
  unsaved?: UriDto;
}

export interface QuickItemDto {
  label: string;
  description?: string;
  detail?: string;
  separator?: boolean;
  picked?: boolean;
  alwaysShow?: boolean;
}

export interface QuickInputState {
  id: string;
  kind: 'pick' | 'input';
  title?: string;
  placeholder?: string;
  prompt?: string;
  value?: string;
  password?: boolean;
  items?: QuickItemDto[];
  canPickMany?: boolean;
  matchOnDescription?: boolean;
  matchOnDetail?: boolean;
  /** Buttons in its title bar; `back` is VS Code's QuickInputButtons.Back. */
  buttons?: { back?: boolean; tooltip?: string }[];
  activeIndexes?: number[];
  selectedIndexes?: number[];
  validationMessage?: string;
  validationSeverity?: Severity;
  busy?: boolean;
  enabled?: boolean;
  ignoreFocusOut?: boolean;
  /** A second box under an input's own, filled in; only the page's own inputs have one. */
  second?: { label: string; value: string; placeholder?: string };
}

export type QuickInputEvent =
  | { id: string; type: 'accept'; value: string; selected: number[] }
  | { id: string; type: 'value'; value: string }
  | { id: string; type: 'active'; active: number[] }
  | { id: string; type: 'selection'; selected: number[] }
  | { id: string; type: 'button'; button: number }
  | { id: string; type: 'hide' };

export interface ProgressStartParams {
  id: string;
  title?: string;
  cancellable: boolean;
}

export interface ProgressReportParams {
  id: string;
  message?: string;
  increment?: number;
}

export interface TerminalCreateParams {
  id: string;
  name: string;
  cwd: string;
}

// ---------------------------------------------------------------------------------------------
// Start-up.

/** What the host tells the workbench once the extension is active. */
export interface HostReadyParams {
  contributions: Contributions;
  /** Every command registered by then (the extension's and the layer's built-ins). */
  commands: string[];
  folders: { name: string; path: string }[];
  platform: NodeJS.Platform;
}

/** What the main process gives the host when it starts it. */
export interface HostInitParams {
  folders: { name: string; path: string }[];
  /** The extension folder: its package.json, dist/ and media/. */
  extensionPath: string;
  /** The app's own data folder (`<appData>/PalimTeX/desktop`). */
  userDataPath: string;
  /** This window's folder for `workspaceState`. */
  workspaceStoragePath: string;
  /** The palimtex CLI the built-in agent works through, and its engine's bundle. */
  cliPath: string;
  agentEnginePath: string;
  appVersion: string;
  /** Prefix of every id this host makes (webview ids are origins, unique across windows). */
  idPrefix: string;
  /** App-level setting defaults that replace the extension's own defaults. */
  settingDefaults: Record<string, unknown>;
}

/** A folder's LaTeX documents (core's root candidates), other .tex files and notes, relative. */
export interface ProjectDocumentsDto {
  documents: { path: string; role: 'main' | 'supplement' | 'other'; reason: string }[];
  texFiles: string[];
  notes: string[];
  notesFolder: string;
}

/** What waits for a person. */
export interface PaperMarksDto {
  suggestions: number;
  comments: number;
}

/** A stretch of a file, in its text with the unsaved changes. */
export interface PaperSpanDto {
  file: string;
  from: number;
  to: number;
  /** Where it is in the saved file, once unsaved changes have moved it. */
  saved?: { from: number; to: number };
}

/** One entry of a document's contents (the place it opens), with what waits up to the next one. */
export interface PaperPlaceDto extends PaperMarksDto, PaperSpanDto {
  /** Before the first heading, a heading, or an included file of text without one. */
  kind: 'front' | 'heading' | 'file';
  /** As plain text; nothing for the front matter. */
  title: string;
  /** 0 for the outermost headings. */
  level: number;
}

/** An image, and where the document shows it. */
export interface PaperFigureDto extends PaperSpanDto {
  /** The image's file name. */
  name: string;
  /** The image, when the folder has it. */
  image?: string;
}

/** A stored version the current text can be compared with (`palimtex.redlineAgainst`). */
export interface PaperVersionDto {
  kind: 'checkpoint' | 'day';
  against: string;
  name: string;
  savedAt: string;
  /** It keeps a text the person did not choose for a file (`palimtex` made it, not they). */
  isKeptText?: boolean;
  /** It keeps a picture, or another whole file, from before another one took its place. */
  isKeptFile?: boolean;
  /** Whose computer it was kept on, when that was another one. */
  keptBy?: string;
}

export interface PaperDocumentDto {
  path: string;
  role: 'main' | 'supplement' | 'other';
  /** Its `\title`, as plain text. */
  title?: string;
  /** In reading order. */
  contents: PaperPlaceDto[];
  /** The .tex files it is made of, itself first. */
  files: string[];
  figures: PaperFigureDto[];
  bibliographies: { path: string; entries: number }[];
  versions: PaperVersionDto[];
  /** Its newest PDF PalimTeX built. */
  pdf?: string;
}

/** The folder a window shows, as a paper. Every path is relative to it, with `/`. */
export interface PaperDto {
  documents: PaperDocumentDto[];
  /** .tex files that are no document, listed when there is none. */
  texFiles: string[];
  /**
   * .tex files beside the documents that none of them reads, with the suggestion that waits to
   * change that (KF D83).
   */
  unused: { file: string; suggested?: string }[];
  /** Markdown files, the latest changed first. */
  notes: string[];
  /** The folder notes are made in, in the opened one; empty for that folder itself. */
  notesFolder: string;
  /** PalimTeX is set up here: opening a document asks nothing first. */
  setUp: boolean;
}

/** The files of the opened folder, as paths in it. */
export interface ProjectFilesDto {
  files: string[];
  /** Folders with more files than are listed (KF D80), and how many more. */
  left: Record<string, number>;
}

// ---------------------------------------------------------------------------------------------
// Method names. Requests expect a reply; notifications do not.

export const HostMethods = {
  // workbench → host requests
  ready: 'host.ready',
  openEditor: 'editor.open',
  resolveView: 'views.resolve',
  docRevert: 'doc.revert',
  executeCommand: 'commands.execute',
  findFiles: 'files.find',
  readPaper: 'paper.read',
  /** Make a note, or copy Markdown files in; answered with their paths in the folder. */
  createNote: 'notes.create',
  createFile: 'files.create',
  addNotes: 'notes.add',
  docAttach: 'doc.attach',
  docPush: 'doc.push',
  docSave: 'doc.save',
  /** Save a file as saving by itself does (`{ uri }`); answered with whether it has the text. */
  docSaveByItself: 'doc.saveByItself',
  /** A text kept of a file, beside the file as it is now (`KeptTextParams`, `KeptTextDto`). */
  keptText: 'keptText.read',
  /** Keep the text its file has, before the kept one takes its place (`KeptBeforePutBack`). */
  keptTextMakeRoom: 'keptText.makeRoom',
  /** One of `AgentCalls`, by name with its arguments. */
  agentCall: 'agent.call',
  // Dictation of PalimTeX's own (./dictation.ts), from a press on Dictate to the words.
  /** Whether to listen now (`{ at }`, a `DictationPlace`); else the person was told why not. */
  dictationBegin: 'dictation.begin',
  /** The words a model is given before the sound. */
  dictationWords: 'dictation.words',
  /** What a model wrote (`DictationSaid`), answered with it put right. */
  dictationSaid: 'dictation.said',
  // workbench → host notifications
  tabsChanged: 'tabs.changed',
  editorSelection: 'editor.selection',
  /** The person went somewhere else: a click, another view, another window. */
  movedOn: 'editor.movedOn',
  /**
   * They are asked whether to save a file whose last view closes, or, without a `uri`, every file as
   * the window closes; or that is over (`{ uri?, asked }`).
   */
  docAskedToSave: 'doc.askedToSave',
  webviewMessage: 'webview.message',
  webviewClosed: 'webview.closed',
  webviewViewState: 'webview.viewState',
  quickInputEvent: 'quickInput.event',
  progressCancel: 'progress.cancel',
  terminalInput: 'terminal.input',
  terminalResize: 'terminal.resize',
  terminalClosed: 'terminal.closed',
  terminalNew: 'terminal.new',
} as const;

export const WorkbenchMethods = {
  // host → workbench requests
  showMessage: 'ui.message',
  openText: 'editor.openText',
  executeCommand: 'workbench.execute',
  /** Answered with a `WhoseText`; `kept`: the text not chosen is kept (`{ uri, kept }`). */
  docWhoseText: 'doc.whoseText',
  // host → workbench notifications
  ready: 'host.ready',
  webviewCreate: 'webview.create',
  webviewHtml: 'webview.html',
  webviewOptions: 'webview.options',
  webviewTitle: 'webview.title',
  webviewPost: 'webview.post',
  webviewReveal: 'webview.reveal',
  webviewDispose: 'webview.dispose',
  editorSelect: 'editor.select',
  editorReveal: 'editor.reveal',
  docUpdates: 'doc.updates',
  docDirty: 'doc.dirty',
  /** A document can only be read, and `why`; without, it can be changed again (`{ uri, why }`). */
  docReadOnly: 'doc.readOnly',
  /** A file began to be saved, or that is over (`{ uri, saving }`). */
  docSaving: 'doc.saving',
  quickInputShow: 'quickInput.show',
  quickInputHide: 'quickInput.hide',
  progressStart: 'progress.start',
  progressReport: 'progress.report',
  progressEnd: 'progress.end',
  outputAppend: 'output.append',
  outputReplace: 'output.replace',
  outputShow: 'output.show',
  terminalCreate: 'terminal.create',
  terminalData: 'terminal.data',
  terminalShow: 'terminal.show',
  terminalExit: 'terminal.exit',
  terminalDispose: 'terminal.dispose',
  contextSet: 'context.set',
  /** Which tabs the right side has (`SideTabChoice[]`), when the person changed that. */
  sideTabs: 'side.tabs',
  /** Saving by itself as the person has it now (`Saving`), when they changed that. */
  saving: 'doc.savingChoice',
  /** What the Refresh button shows (`RefreshSaysDto`, KF D130). */
  refreshSays: 'refresh.says',
  /** Dictate was pressed, in the box the person is in (`{ at }`). */
  dictate: 'dictation.press',
  /** Stop listening without writing it down, and say why (`{ why }`). */
  dictationStop: 'dictation.stop',
  filesChanged: 'files.changed',
  agentState: 'agent.state',
  agentItem: 'agent.item',
  agentMemory: 'agent.memory',
  hostLog: 'host.log',
} as const;

/** What the Refresh button shows: that it looks, or what was found, short and in sentences. */
export interface RefreshSaysDto {
  isLooking: boolean;
  short: string;
  full: string;
}

/** Main → host requests, and what it tells the host. */
export const HostControlMethods = {
  /** The window is closed: answered once every file being saved is whole. */
  finish: 'host.finish',
  /** Told whenever the window comes to the front, or something else does (`{ inFront }`). */
  inFront: 'host.inFront',
  /** Told what speech models are on this computer, as it changes (`SpeechModelsDto`). */
  speechModels: 'host.speechModels',
} as const;

/** Host → main requests (native things only the main process can do). */
export const MainMethods = {
  messageBox: 'native.messageBox',
  openDialog: 'native.openDialog',
  saveDialog: 'native.saveDialog',
  openExternal: 'native.openExternal',
  revealInOs: 'native.reveal',
  /** A picture inside the window's folder, for the agent to look at (`ToolPicture`). */
  picture: 'native.picture',
  // Speech (../main/speech.ts); a model is named by its `{ id }`.
  speechModels: 'speech.models',
  /** Answered with `SpeechModelsDto` once it is here, was stopped or failed. */
  speechDownload: 'speech.download',
  speechCancel: 'speech.cancel',
  speechDelete: 'speech.delete',
  /** Show the folder the models are in, in the system's file manager. */
  speechFolder: 'speech.folder',
  /** Whether the app may use the microphone; the first time, the system asks the person. */
  microphone: 'speech.microphone',
  /** Open the page of the system's settings where the microphone is allowed. */
  microphoneSettings: 'speech.microphoneSettings',
  clipboardRead: 'native.clipboardRead',
  clipboardWrite: 'native.clipboardWrite',
  // The agent's sign-ins (../main/secrets.ts): changed between `begin` and `end`.
  secretList: 'secrets.list',
  secretRead: 'secrets.read',
  secretBegin: 'secrets.begin',
  secretEnd: 'secrets.end',
} as const;

/** Workbench ↔ main IPC channels (through the preload bridge). */
export const IpcChannels = {
  // workbench → main (invoke)
  webviewContent: 'webview:content',
  webviewRelease: 'webview:release',
  popupMenu: 'menu:popup',
  openFolder: 'window:openFolder',
  openRecent: 'window:openRecent',
  openHome: 'window:openHome',
  newPaper: 'paper:new',
  choosePaperPlace: 'paper:choosePlace',
  createPaper: 'paper:create',
  setPaperTitle: 'window:paperTitle',
  thumbnail: 'image:thumbnail',
  picture: 'image:picture',
  noteApps: 'note:apps',
  chooseNotes: 'note:choose',
  openNote: 'note:open',
  appInfo: 'app:info',
  texNotice: 'app:texNotice',
  openTexDownload: 'app:openTexDownload',
  setDocumentEdited: 'window:edited',
  messageBox: 'window:messageBox',
  closeNotSaved: 'window:closeNotSaved',
  /** Make a speech model ready (its id), while the person speaks. */
  speechPrepare: 'speech:prepare',
  /** Write down a recording (its sound, `SpeechAsked`), answered with a `SpeechWritten`. */
  speechWrite: 'speech:write',
  // workbench → main (send, answered at once)
  closeWaits: 'window:closeWaits',
  // workbench → main (send)
  connectHost: 'host:connect',
  // main → workbench (events)
  hostPort: 'host:port',
  menuCommand: 'menu:command',
  hostExited: 'host:exited',
} as const;

/** A native message box the workbench asks for (closing a tab with unsaved changes). */
export interface MessageBoxParams {
  severity: Severity;
  message: string;
  detail?: string;
  buttons: string[];
  cancelId: number;
  /** The button Return presses; the first one otherwise. */
  defaultId?: number;
}

export interface AppInfo {
  platform: NodeJS.Platform;
  version: string;
  folder?: string;
  recent: RecentPaper[];
  home: string;
  /** Where a new paper's folder is made unless another is chosen. */
  newPapersIn: string;
  /** The person's choice of the right side's tabs, as saved (`sideTabs` reads it). */
  sideTabs?: unknown;
  /** Saving by itself, as saved (`savingChoice` reads it). */
  saving?: unknown;
}

/**
 * Where to get the TeX distribution that renders PDFs (`latexmk` comes with it), told while
 * it is not installed (KF D119).
 */
export interface TexDownload {
  /** What to install: MacTeX, MiKTeX, TeX Live. */
  name: string;
  url: string;
}

/** A paper opened before, as the Papers page and the menus list it. */
export interface RecentPaper {
  folder: string;
  title?: string;
  /** When it was last opened (ISO time); not known for one opened by an earlier version. */
  openedAt?: string;
}

/** One item of a menu the main process shows (right-click menus). */
export interface MenuItemDto {
  id?: string;
  label?: string;
  type?: 'normal' | 'separator' | 'submenu' | 'checkbox';
  enabled?: boolean;
  checked?: boolean;
  role?: 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo';
  submenu?: MenuItemDto[];
}
