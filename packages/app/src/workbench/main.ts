/**
 * The workbench: the window's own page. It lays out the window, connects to this window's
 * extension host, and answers the host's requests (show this editor, this message, this quick
 * pick) with the pieces in this folder. Without a folder it shows the papers opened before.
 */
import { commandLabel, menuGroups, type Contributions } from '../shared/contributions.js';
import { speechModel, type DictationPlace } from '../shared/dictation.js';
import { takeEditKey, type EditStep } from '../shared/edit-keys.js';
import { chordLabel, normalizeChord, type KeyPress } from '../shared/keybindings.js';
import { isMarkdown, isPicture } from '../shared/open-with.js';
import { PAPER_VIEWS, type PaperView } from '../shared/paper-views.js';
import {
  HostMethods,
  WorkbenchMethods,
  type AppInfo,
  type GroupTarget,
  type HostReadyParams,
  type KeptBeforePutBack,
  type KeptTextDto,
  type KeptTextParams,
  type MenuItemDto,
  type MessageParams,
  type OpenTextParams,
  type PaperDto,
  type PaperSpanDto,
  type ProgressReportParams,
  type ProgressStartParams,
  type ProjectFilesDto,
  type QuickInputState,
  type QuickItemDto,
  type RangeDto,
  type RefreshSaysDto,
  type SelectionDto,
  type TabsStateDto,
  type TerminalCreateParams,
  type UriDto,
  type WebviewCreateParams,
  type WebviewHtmlParams,
  type WebviewOptionsDto,
} from '../shared/protocol.js';
import type { CommentPicture } from '@palimtex/core/browser';
import { showPictureLarge } from '@palimtex/webview-doc/pictures';
import type { AgentItem, AgentPassage, AgentStateDto } from '../shared/agent.js';
import type { SideTabChoice } from '../shared/side-tabs.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { savingChoice, type Saving } from '../shared/saving.js';
import { whenHolds, type ContextValue } from '../shared/when.js';
import { AgentView } from './agent-view.js';
import { connectHost, native } from './bridge.js';
import { CommandService, ContextKeys, KeybindingService } from './commands.js';
import { h } from './dom.js';
import { EditorArea } from './editors.js';
import { FindBar, type FindIn, type FindPlace } from './find.js';
import { baseName } from './labels.js';
import { Layout, type KeysPart, type PartName } from './layout.js';
import { connectLeftSide, markWhere, placeIn } from './left-side.js';
import { newFiles, whereNoteIs } from './new-files.js';
import { Notifications } from './notifications.js';
import { OutputView } from './output.js';
import { fileUri, firstPlace, fsPath, PaperPanel } from './paper-panel.js';
import { Dictation, type DictationBox } from './dictation.js';
import { record } from './microphone.js';
import { PictureCache } from './pictures.js';
import { QuickInputWidget, stripIcons, type QuickController } from './quick-input.js';
import { ReviewView } from './review-view.js';
import { FilesBeingSaved, HeldWindow, askCloseAnyway, askWhoseText, onMovedOn } from './saving.js';
import { SidePanel } from './side-panel.js';
import { Terminals } from './terminals.js';
import { HISTORY_TAB, PageTab, THREADS_TAB, TODOS_TAB } from './page-tab.js';
import { KeptTextView } from './kept-text.js';
import { uriKey } from './text-editor.js';
import { OpenWithButton } from './open-with.js';
import { ViewHeader } from './view-header.js';
import {
  paperViewOf,
  savedView,
  titleSavedState,
  viewName,
  waitingView,
  type LastView,
} from './views.js';
import { papersHome, paperStart } from './welcome.js';
import { WebviewFrames, type WebviewFrame } from './webviews.js';

/** The workbench's own commands that the palette lists. */
const APP_COMMANDS: [string, string][] = [
  ['workbench.action.files.save', 'File: Save'],
  ['workbench.action.files.saveAll', 'File: Save All'],
  ['palimtex.app.newPaper', 'File: New Paper…'],
  ['palimtex.app.newFile', 'File: New File…'],
  ['palimtex.app.newNote', 'File: New Note…'],
  ['palimtex.app.addNotes', 'File: Add Markdown Files…'],
  ['workbench.action.files.openFolder', 'File: Open Paper…'],
  ['palimtex.app.openHome', 'File: Papers'],
  ['workbench.action.closeActiveEditor', 'File: Close'],
  ['workbench.action.quickOpen', 'Go to File…'],
  ...PAPER_VIEWS.map((view): [string, string] => [view.command, `View: Show ${view.label}`]),
  ['palimtex.app.plainNotes', 'View: Show Notes Formatted or as Plain Markdown'],
  ['workbench.action.toggleSidebarVisibility', 'View: Show or Hide the Contents'],
  ['workbench.action.toggleAuxiliaryBar', 'View: Show or Hide the Right Panel'],
  ['palimtex.app.toggleAgent', 'View: Show or Hide the Agent'],
  ['palimtex.app.newAgentSession', 'Agent: New Session'],
  ['palimtex.app.agentMemory', 'Agent: Instructions and Memory'],
  ['palimtex.app.agentAccounts', 'Agent: Models and Accounts'],
  ['workbench.action.output.toggleOutput', 'View: Show or Hide Output'],
  ['workbench.action.terminal.new', 'Terminal: New Terminal'],
  ['workbench.action.terminal.toggleTerminal', 'View: Show or Hide Terminal'],
  ['actions.find', 'Find'],
  ['workbench.action.reloadWindow', 'Developer: Reload Window'],
];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const RECENT_COMMANDS_KEY = 'palimtex.recentCommands';

function pressOf(event: KeyboardEvent): KeyPress {
  return {
    key: event.key,
    code: event.code,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  };
}

async function start(): Promise<void> {
  const info: AppInfo = await native.appInfo();
  const platform = info.platform;
  const showInOs = platform === 'win32' ? 'Show in File Explorer' : 'Show in Finder';
  const layout = new Layout(platform);
  document.body.append(layout.root);
  const folder = info.folder ? { name: baseName(info.folder), path: info.folder } : undefined;
  document.title = folder?.name ?? 'Papers';
  const isNew = new URLSearchParams(location.search).has('new');
  const shortcut = (chord: string) => chordLabel(normalizeChord(chord, platform), platform);

  const context = new ContextKeys();
  const commands = new CommandService();
  const keybindings = new KeybindingService(platform, context, commands);
  const notifications = new Notifications(layout.overlay);
  commands.onError = (message) => notifications.error(message);
  // Every start while TeX is missing, once: it stays until closed (KF D119).
  void native.texNotice().then(async (tex) => {
    if (!tex) return;
    const pressed = await notifications.show({
      severity: 'warning',
      message: 'PDFs cannot be rendered: TeX is not installed',
      detail: `PalimTeX renders PDFs with latexmk, which comes with ${tex.name}. Reading, reviewing and editing work without it. After installing it, quit and reopen PalimTeX.`,
      items: [`Download ${tex.name}`],
      modal: false,
    });
    if (pressed === 0) await native.openTexDownload();
  });
  const quick = new QuickInputWidget(layout.overlay);
  // Set once the host answers (a window without a folder has neither).
  let host: RpcEndpoint | undefined = undefined;
  let contributions: Contributions | undefined = undefined;
  let focus: TabsStateDto['focus'] = 'none';
  let saving = savingChoice(info.saving);
  /** The page is loaded again, which is no closing. */
  let reloading = false;
  const reload = () => {
    reloading = true;
    location.reload();
  };

  /** What was typed is saved by itself, where that is on. */
  const movedOn = () => host?.notify(HostMethods.movedOn);
  const saveByItself = async (uri: UriDto): Promise<boolean> =>
    saving.on && host
      ? host.request<boolean>(HostMethods.docSaveByItself, { uri }).catch(() => false)
      : false;
  onMovedOn(window, movedOn);

  /** The part last clicked or gone to: what a key acts on. */
  let keysIn: KeysPart = 'middle';
  /** The view in it whose page has the cursor (`document.activeElement` can name one before it). */
  let keysFrame: string | undefined;

  // ---------------------------------------------------------------------------------------------
  // Parts

  const frames = new WebviewFrames(layout.webviewLayer, {
    keydown: (_frame, press) => {
      if (press.key === 'Escape' && dictation.isListening) void dictation.stop();
      else keybindings.dispatchFromView(press);
    },
    contextmenu: (frame, where) => void webviewMenu(frame, where),
    focus: (frame) => frameFocused(frame),
    blur: () => {
      // What a page says comes late: it had the cursor for a moment, as when the window came to
      // the front with a click beside it.
      const { activeElement } = document;
      if (activeElement && activeElement.tagName !== 'IFRAME') partOf(activeElement as HTMLElement);
    },
    movedOn: () => movedOn(),
  });
  const viewsRoot = h('div', { class: 'views' });
  const startPage = folder
    ? paperStart(folder.name, {
        open: (relPath) => openFile(relPath),
        goToFile: () => void commands.run('workbench.action.quickOpen'),
        openFolder: () => void native.openFolder(),
      })
    : undefined;
  const papers = folder ? undefined : papersHome(info, shortcut);
  const emptyState = (startPage ?? papers)!.element;
  layout.editorArea.append(viewsRoot, emptyState);
  const findBar = new FindBar(shortcut);
  const editors = new EditorArea(
    viewsRoot,
    {
      frames,
      context,
      host: () => host,
      confirmClose: async (label) => {
        const choice = await native.messageBox({
          severity: 'warning',
          message: `Save the changes you made to ${label}?`,
          detail: 'They are lost if you don’t save them.',
          buttons: ['Save', 'Don’t Save', 'Cancel'],
          cancelId: 2,
        });
        return choice === 0 ? 'save' : choice === 1 ? 'discard' : 'cancel';
      },
      noteOf: (uri) => {
        const note = relPathOf(uri);
        if (!note || !isMarkdown(note)) return undefined;
        return {
          note,
          picture: (relPath) => pictures.get(relPath),
          openFile: (relPath) => openFile(relPath),
          openWeb: (url) => void window.open(url),
        };
      },
      picture: (uri) => pictures.get(relPathOf(uri) ?? ''),
      notSaved: (label) =>
        notifications.error(`${label} could not be saved. Copy what you wrote before closing it.`),
      // The check is in one of them, and only a check answers.
      savedAsAsked: () => {
        header.savedAsAsked();
        panel?.savedAsAsked();
      },
      focusState: () => focus,
      changed: () => updateChrome(),
      movedOn: () => movedOn(),
      saveByItself,
    },
    new FilesBeingSaved(
      (name) => notifications.busy(`Saving ${name}…`),
      () => updateChrome(),
    ),
  );
  const fsPathOf = (relPath: string) => fsPath(uriOf(relPath));
  const pictures = new PictureCache(native.picture, fsPathOf);
  const header = new ViewHeader(layout.centerTitle, layout.centerActions, {
    commands,
    context,
    contributions: () => contributions,
    choose: (view) => void showPaperView(view),
    close: () => void closeActive(),
    addToPaper: ({ file }) =>
      void commands.run('palimtex.addFileToDocument', { $uri: uriOf(file) }),
    shortcut,
  });

  const openWith = new OpenWithButton({
    appsFor: native.noteApps,
    openWith: native.openNote,
    popupMenu: native.popupMenu,
    isPlain: () => editors.notesArePlain,
    showPlain: (plain) => editors.showNotesPlain(plain),
    save: async () => {
      if (editors.active?.dirty) await editors.save(editors.active.uri);
      return !editors.active?.dirty;
    },
    error: (message) => notifications.error(message),
  });
  layout.centerTitle.append(openWith.element);

  // The right panel: Review, Agent, To-dos, History, Terminal, Threads and Output in tabs (KF D55,
  // D60, D118).
  const side = new SidePanel(
    layout.auxbar,
    {
      isVisible: () => layout.isVisible('auxbar'),
      setVisible: (visible) => layout.setVisible('auxbar', visible),
      setMinWidth: (width) => layout.setAuxbarMin(width),
      popupMenu: native.popupMenu,
      saveTabs: (tabs) => void commands.run('palimtex.app.setSideTabs', tabs),
      shownChanged: () => findFollows(),
    },
    `Hide the right panel (${shortcut('cmdorctrl+alt+b')})`,
    info.sideTabs,
  );
  const review = new ReviewView(frames, commands, context);
  const pageDeps = {
    toEditor: (params: WebviewCreateParams) => editors.adoptWebview(params),
    fromEditor: (id: string) => editors.releaseWebview(id),
    revealEditor: (id: string) => editors.reveal(id, undefined, false),
    inEditor: (id: string) => editors.view(id) !== undefined,
  };
  /** The tabs that show one of the extension's pages: To-dos, Threads and History. */
  const pageTabs = [
    ['todos', new PageTab(frames, commands, pageDeps, TODOS_TAB)],
    ['threads', new PageTab(frames, commands, pageDeps, THREADS_TAB)],
    ['history', new PageTab(frames, commands, pageDeps, HISTORY_TAB)],
  ] as const;
  const pageTabOf = (id: string) => pageTabs.find(([, tab]) => tab.owns(id));
  const agent = new AgentView({
    call: (name, ...args) =>
      host
        ? host.request(HostMethods.agentCall, { call: name, args })
        : Promise.reject(new Error('Open a paper first.')),
    popupMenu: native.popupMenu,
    pick: (placeholder, items, accept) => showLocalPick(placeholder, items, accept),
    recentPapers: async () =>
      (await native.appInfo()).recent.map(({ folder: of, title }) => ({
        folder: of,
        title: title ?? baseName(of),
      })),
    paperTitle: () => paper?.documents[0]?.title || baseName(folder?.path ?? ''),
    shown: () => {
      const view = PAPER_VIEWS.find(({ id }) => id === paperViewOf(editors.active));
      const file = place && relPathOf(place);
      return view && file ? { file, view: view.label } : undefined;
    },
    showTerminal: () => side.select('terminal', true),
    dictate: () => {
      boxAsked = agent.box;
      // The host has said so by the time this is over, if it is not the system's to do.
      void Promise.resolve(commands.run('palimtex.dictate')).finally(() => (boxAsked = undefined));
    },
    openSettings: () => void commands.run('palimtex.openSettings', 'agent'),
    changed: () => side.mark('agent', agent.unseen),
    error: (message) => notifications.error(message),
  });
  // Every Dictate button comes here by way of the extension, which starts the system's dictation
  // instead while the person has that chosen.
  let boxAsked: DictationBox | undefined;
  const dictation = new Dictation({
    begin: (at) => host!.request(HostMethods.dictationBegin, { at }),
    record,
    prepare: ({ model }) => void native.speechPrepare(model),
    wordsFor: async ({ model }) =>
      speechModel(model)?.takesWords ? host!.request(HostMethods.dictationWords) : [],
    write: native.speechWrite,
    spelledRight: (text) => native.spelledRight([...new Set(text.match(/[\p{L}\p{M}]+/gu) ?? [])]),
    putRight: (said) => host!.request(HostMethods.dictationSaid, said),
    tell: (message) =>
      void notifications.show({ severity: 'warning', message, items: [], modal: false }),
    unplaced: (said) => void keepSaid(said),
  });
  /** The box is gone: what was said can still be taken along. */
  async function keepSaid(said: string): Promise<void> {
    const pressed = await notifications.show({
      severity: 'info',
      message: 'The box you spoke into is closed',
      detail: said,
      items: ['Copy What You Said'],
      modal: false,
    });
    if (pressed === 0) await navigator.clipboard.writeText(said);
  }
  function dictate(at?: DictationPlace): void {
    const asked = boxAsked;
    boxAsked = undefined;
    const file = place && relPathOf(place);
    void dictation.press(
      () =>
        asked ?? (keysFrame ? frames.dictateIn(keysFrame, () => void dictation.stop()) : undefined),
      at ?? (file ? { file } : undefined),
    );
  }
  const terminals = new Terminals(() => host);
  const output = new OutputView();
  side.add('review', review);
  side.add('agent', agent);
  for (const [name, tab] of pageTabs) side.add(name, tab);
  side.add('terminal', terminals);
  side.add('output', output);
  terminals.onChanged = () => side.refreshToolbar('terminal');
  output.onChanged = () => side.refreshToolbar('output');
  // Shown only while the panel is hidden: always a way back (KF D54).
  layout.centerActions.append(
    h(
      'div',
      { class: 'show-auxbar' },
      side.titleButton('review', 'Review', 'Show comments, suggestions and history'),
      side.titleButton('agent', 'Agent', `Show the agent (${shortcut('cmdorctrl+l')})`),
    ),
  );

  // The left side: the paper (its contents, figures, references and versions).
  const panel = folder
    ? new PaperPanel({
        folder,
        fsPathOf,
        showPlace: (relPath, place, view) => showPlace(relPath, place, view),
        openFile: (relPath) => openFile(relPath),
        compareWith: (document, against) =>
          void commands.run('palimtex.redlineAgainst', { $uri: uriOf(document) }, against),
        openKeptText: (document, id) => void openKeptText({ document, id }),
        saveVersion: () => void commands.run('palimtex.addCheckpoint'),
        revealInOs: (relPath) => void commands.run('revealFileInOS', { $uri: uriOf(relPath) }),
        goToFile: () => void commands.run('workbench.action.quickOpen'),
        files: () => allFiles(),
        newNote: (folder) => newNote(folder),
        newFile: (folder) => newFile(folder),
        addNotes: () => void addNotes(),
        paperMenu: (x, y) => void paperMenu(x, y),
        shortcut,
      })
    : undefined;
  if (panel) layout.sidebar.append(panel.element);

  if (!folder) {
    layout.root.classList.add('no-folder');
    layout.setVisible('sidebar', false);
    layout.setVisible('auxbar', false);
  }

  layout.onDidLayout(() => {
    frames.scheduleLayout();
    terminals.fit();
  });
  layout.onDidChangeVisibility((part: PartName, visible) => {
    context.set(`${part}Visible`, visible);
    if (part === 'auxbar') side.visibilityChanged();
    // What is gone has no keys: the middle is always there.
    if (!visible && keysIn === (part === 'sidebar' ? 'left' : 'right')) setFocus('editor');
    // The check goes where it is in sight (KF D199).
    if (part === 'sidebar') updateChrome();
    else findFollows();
  });

  // ---------------------------------------------------------------------------------------------
  // Focus and chrome

  function setFocus(next: TabsStateDto['focus']): void {
    focus = next;
    if (next !== 'none' && next !== 'quickInput') {
      keysIn = next === 'explorer' ? 'left' : next === 'editor' ? 'middle' : 'right';
      layout.showKeys(keysIn);
    }
    context.set('sideBarFocus', next === 'explorer' || next === 'sidebar');
    context.set('panelFocus', next === 'panel');
    context.set('terminalFocus', next === 'panel' && terminals.focused());
    context.set('editorFocus', next === 'editor');
    context.set('inQuickOpen', next === 'quickInput');
    editors.report();
  }

  function frameFocused(frame: WebviewFrame): void {
    keysFrame = frame.id;
    const beside = review.owns(frame.id) || pageTabs.some(([, tab]) => tab.owns(frame.id));
    setFocus(beside ? 'sidebar' : 'editor');
  }

  function partOf(target: HTMLElement): void {
    if (target.tagName === 'IFRAME') {
      // A frame given the focus from here does not always say so itself.
      const frame = frames.all().find(({ iframe }) => iframe === target);
      if (frame) frameFocused(frame);
      return;
    }
    const part = target.closest<HTMLElement>('[data-part], .quick-input');
    if (!part) return;
    keysFrame = undefined;
    if (part.classList.contains('quick-input')) setFocus('quickInput');
    else if (part.dataset.part === 'sidebar') setFocus('explorer');
    else if (part.dataset.part === 'panel') setFocus('panel');
    else if (part.dataset.part === 'auxbar') setFocus('sidebar');
    else if (part.dataset.part === 'editor') setFocus('editor');
  }
  const partFocused = (event: Event) => partOf(event.target as HTMLElement);
  document.addEventListener('focusin', partFocused);
  // The keys are for the part last clicked, also where the click gives nothing the focus (KF D133).
  document.addEventListener('mousedown', partFocused, true);

  let lastEdited = false;
  function updateChrome(): void {
    const view = editors.active;
    const tex = paperViewOf(view);
    if (tex && tex !== 'pdf' && view?.uri) place = view.uri;
    const unseen = editors
      .all()
      .filter((open) => open.unseen)
      .flatMap((open) => paperViewOf(open) ?? []);
    const shownFile = view?.uri && relPathOf(view.uri);
    const dirty = editors.dirtyUris();
    const hasPaper = folder !== undefined && (place !== undefined || Boolean(view));
    const files = {
      unsaved: dirty,
      isSaving: editors.beingSaved.takesLong,
      isTitleShown: panel !== undefined && layout.isVisible('sidebar'),
    };
    header.update(
      view,
      unseen,
      hasPaper,
      paper?.unused.find(({ file }) => file === shownFile),
      files,
    );
    panel?.showSaved(titleSavedState({ ...files, hasPaper }), files.isSaving);
    openWith.show(shownFile && isMarkdown(shownFile) ? shownFile : undefined);
    emptyState.classList.toggle('hidden', view !== undefined);
    document.title = [
      view && viewName(view.label),
      paper?.documents[0]?.title ?? folder?.name ?? 'Papers',
    ]
      .filter(Boolean)
      .join(' — ');
    if (dirty.length > 0 !== lastEdited) {
      lastEdited = dirty.length > 0;
      void native.setDocumentEdited(lastEdited);
    }
    panel?.setUnsaved(dirty.flatMap((uri) => relPathOf(uri) ?? []));
    if (panel) markWhere(panel, view, place, relPathOf);
    saveView();
    findFollows();
  }

  // ---------------------------------------------------------------------------------------------
  // The paper, one view at a time

  /** The paper as the left side lists it. */
  let paper: PaperDto | undefined;
  /** The .tex file the person is in: what Document and Source show. */
  let place: UriDto | undefined;

  const uriOf = (relPath: string): UriDto =>
    fileUri(joinPath(folder?.path ?? '', relPath, platform));
  /** A file's path in the paper's folder, with `/`; undefined for a file outside it. */
  function relPathOf(uri: UriDto): string | undefined {
    const root = folder && `${fileUri(folder.path).path.replace(/\/+$/, '')}/`;
    return root && uri.scheme === 'file' && uri.path.startsWith(root)
      ? uri.path.slice(root.length)
      : undefined;
  }

  let reading: Promise<void> | undefined;
  let readAgain = false;
  /** Read the paper; asked again while it is being read, it is read once more after. */
  function readPaper(): Promise<void> {
    if (!folder || !host) return Promise.resolve();
    if (reading) {
      readAgain = true;
      return reading;
    }
    reading = (async () => {
      do {
        readAgain = false;
        const read = await commands.runHost<PaperDto>(HostMethods.readPaper, { root: folder.path });
        if (!read) break;
        paper = read;
        panel?.setPaper(read);
        startPage?.show(read);
        const title = read.documents[0]?.title;
        if (title) void native.setPaperTitle(title);
        updateChrome();
      } while (readAgain);
    })().finally(() => {
      reading = undefined;
    });
    return reading;
  }

  /** Show a place of the paper in a view: the one given, else the one the person is in. */
  function showPlace(
    relPath: string,
    chosen?: PaperSpanDto,
    view?: PaperView,
    mode?: 'editing',
  ): void {
    const target = view ?? paperViewOf(editors.active) ?? lastView?.view ?? 'document';
    const { from, to } = placeIn(target, chosen);
    const uri = uriOf(relPath);
    place = uri;
    // Only a file was asked for and it is open: its view keeps its place.
    const open = from === undefined && target !== 'pdf' && editors.paperView(target, uri);
    if (open) editors.activate(open, true);
    else void commands.run('palimtex.showPlace', { $uri: uri }, target, from, to, mode);
  }

  /** The switch: what waits there (its dot), else the same file as Document or Source, or the PDF. */
  function showPaperView(view: PaperView): void {
    const waiting = waitingView(editors.all(), view);
    if (waiting) {
      editors.activate(waiting, true);
      return;
    }
    const uri = place ?? (paper?.documents[0] && uriOf(firstPlace(paper.documents[0])));
    const relPath = uri && relPathOf(uri);
    if (relPath) showPlace(relPath, undefined, view);
  }

  /** Open a file of the folder: a .tex file in the view the person is in, else its own. */
  function openFile(relPath: string): void {
    const uri = uriOf(relPath);
    if (isPicture(relPath)) {
      editors.openPicture(uri, baseName(relPath));
      return;
    }
    const source = paperViewOf(editors.active) === 'source' && /\.tex$/i.test(relPath);
    host
      ?.request(HostMethods.openEditor, { uri, ...(source ? { viewType: 'default' } : {}) })
      .catch(async (error) => {
        // Not text, or gone meanwhile: the person can still see where it is.
        const choice = await notifications.show({
          severity: 'info',
          message: messageOf(error),
          items: [showInOs],
          modal: false,
        });
        if (choice === 0) void commands.run('revealFileInOS', { $uri: uri });
      });
  }

  /** ⌘W: anything opened over the paper closes; on the paper itself, the window does. */
  async function closeActive(): Promise<void> {
    const view = editors.active;
    if (view && !paperViewOf(view)) {
      await editors.close(view);
      return;
    }
    if (agent.running || terminals.running() > 0) {
      const choice = await native.messageBox({
        severity: 'warning',
        message: agent.running
          ? 'Close this paper while the agent is working?'
          : 'Close this paper and end its terminal?',
        detail: agent.running
          ? 'It stops. What it has suggested so far is kept.'
          : 'An agent working in the terminal stops.',
        buttons: ['Close', 'Cancel'],
        cancelId: 1,
      });
      if (choice !== 0) return;
    }
    window.close();
  }

  /** The paper's name opens this: other papers, each in its own window. */
  async function paperMenu(x: number, y: number): Promise<void> {
    if (!folder) return;
    const { recent } = await native.appInfo();
    const others = recent.filter((other) => other.folder !== folder.path).slice(0, 8);
    const chosen = await native.popupMenu(
      [
        ...others.map((other, index) => ({
          id: String(index),
          label: other.title ?? baseName(other.folder),
        })),
        ...(others.length > 0 ? [{ type: 'separator' as const }] : []),
        { id: 'new', label: 'New Paper…' },
        { id: 'open', label: 'Open Paper…' },
        { id: 'home', label: 'Papers' },
        { type: 'separator' },
        {
          id: 'reveal',
          label: showInOs,
        },
      ],
      x,
      y,
    );
    const other = chosen === undefined ? undefined : others[Number(chosen)];
    if (other) await native.openRecent(other.folder);
    else if (chosen === 'new') await native.newPaper();
    else if (chosen === 'open') await native.openFolder();
    else if (chosen === 'home') await native.openHome();
    else if (chosen === 'reveal')
      await commands.run('revealFileInOS', { $uri: fileUri(folder.path) });
  }

  // ---------------------------------------------------------------------------------------------
  // Keyboard, menus, closing

  /** Undo or redo pressed in the middle, beside its text: the view shown takes it. */
  function changeBackInView(step: EditStep): void {
    if (focus !== 'editor') return;
    const view = editors.active;
    if (view?.text) view.text.changeBack(step);
    else if (paperViewOf(view) === 'document') void commands.run(`palimtex.doc.${step}`);
  }

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (takeEditKey(event, platform, changeBackInView)) return;
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d+$/.test(event.key)) return;
    if (keybindings.dispatch(pressOf(event))) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  // Escape ends the listening, wherever the cursor is; a view's page does the same in itself.
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !dictation.isListening) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void dictation.stop();
    },
    true,
  );

  native.onMenuCommand((id) => void commands.run(id));

  document.addEventListener('contextmenu', (event) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    const editable = target.closest('input, textarea, [contenteditable="true"], .cm-content');
    event.preventDefault();
    if (!editable) return;
    void native.popupMenu(
      [
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { role: 'selectAll' },
      ],
      event.clientX,
      event.clientY,
    );
  });

  let closingAfterSave = false;
  const held = new HeldWindow(
    editors.beingSaved,
    (names) => askCloseAnyway(names, native.messageBox),
    () => window.close(),
    (unsaved) => {
      if (!saving.on || !host || reloading) return undefined;
      const uris = editors.dirtyUris().filter((uri) => unsaved.includes(uriKey(uri)));
      return Promise.all(uris.map(saveByItself));
    },
    (asked) => host?.notify(HostMethods.docAskedToSave, { asked }),
  );
  window.addEventListener('beforeunload', (event) => {
    const next = held.closing(editors.dirtyUris().map(uriKey));
    reloading = false;
    // Nothing to ask about yet: once the file is saved, the window closes, or asks then.
    if (next === 'waits') closingAfterSave = false;
    else if (next === 'closes' || closingAfterSave) return;
    event.preventDefault();
    event.returnValue = false;
    if (next === 'waits') native.closeWaits();
  });

  async function webviewMenu(
    frame: WebviewFrame,
    where: { x: number; y: number; hasSelection: boolean; editable: boolean },
  ): Promise<void> {
    const lookup = (key: string): ContextValue =>
      key === 'webviewId' ? frame.viewType : context.lookup(key);
    const holds = (when: string | undefined) => whenHolds(when, lookup);
    const items: MenuItemDto[] = [];
    if (where.editable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
    else if (where.hasSelection) items.push({ role: 'copy' });
    const toItems = (menu: string): MenuItemDto[] =>
      menuGroups(contributions?.menus[menu] ?? [], holds).flatMap((group, index) => [
        ...(index > 0 ? [{ type: 'separator' as const }] : []),
        ...group.flatMap((item): MenuItemDto[] => {
          if (item.submenu) {
            const label =
              contributions?.submenus.find((s) => s.id === item.submenu)?.label ?? item.submenu;
            return [{ type: 'submenu', label, submenu: toItems(item.submenu) }];
          }
          const command = contributions?.commands.find((c) => c.command === item.command);
          return command ? [{ id: command.command, label: menuTitle(command.title) }] : [];
        }),
      ]);
    const contributed = toItems('webview/context');
    if (items.length > 0 && contributed.length > 0) items.push({ type: 'separator' });
    items.push(...contributed);
    if (items.length === 0) return;
    const chosen = await native.popupMenu(items, where.x, where.y);
    if (chosen) await commands.run(chosen);
  }

  // ---------------------------------------------------------------------------------------------
  // Quick input: the host's, the Command Palette, Go to File

  function hostController(id: string): QuickController {
    const send = (event: Record<string, unknown>) =>
      host?.notify(HostMethods.quickInputEvent, { id, ...event });
    return {
      accept: (value, selected) => send({ type: 'accept', value, selected }),
      value: (value) => send({ type: 'value', value }),
      active: (active) => send({ type: 'active', active }),
      selection: (selected) => send({ type: 'selection', selected }),
      button: (button) => send({ type: 'button', button }),
      hide: () => send({ type: 'hide' }),
    };
  }

  let localQuickId = 0;
  function showLocalPick(
    placeholder: string,
    items: QuickItemDto[],
    accept: (index: number) => void,
    options: { matchOnDescription?: boolean } = {},
  ): void {
    const id = `local-${++localQuickId}`;
    quick.show(
      { id, kind: 'pick', placeholder, items, matchOnDescription: options.matchOnDescription },
      {
        accept: (_value, selected) => {
          quick.hide(id);
          const index = selected[0];
          if (index !== undefined) accept(index);
        },
        hide: () => undefined,
      },
    );
  }

  function showCommandPalette(): void {
    const lookup = context.lookup;
    const hidden = new Set(
      (contributions?.menus.commandPalette ?? [])
        .filter((item) => item.command && !whenHolds(item.when, lookup))
        .map((item) => item.command!),
    );
    const entries: { id: string; label: string }[] = [];
    for (const command of contributions?.commands ?? []) {
      if (hidden.has(command.command) || !commands.hostCommands.has(command.command)) continue;
      entries.push({ id: command.command, label: stripIcons(commandLabel(command)) });
    }
    for (const [id, label] of APP_COMMANDS) {
      if (folder || !id.startsWith('workbench.action.terminal')) entries.push({ id, label });
    }
    entries.sort((a, b) => a.label.localeCompare(b.label));
    const recent = readRecent().filter((id) => entries.some((entry) => entry.id === id));
    const ordered = [
      ...recent.map((id) => entries.find((entry) => entry.id === id)!),
      ...entries.filter((entry) => !recent.includes(entry.id)),
    ];
    const items: QuickItemDto[] = ordered.map((entry) => {
      const chord = keybindings.chordFor(entry.id);
      return { label: entry.label, description: chord ? chordLabel(chord, platform) : undefined };
    });
    showLocalPick('Type the name of a command to run.', items, (index) => {
      const entry = ordered[index];
      if (!entry) return;
      writeRecent(entry.id);
      void commands.run(entry.id);
    });
  }

  let fileList: Promise<ProjectFilesDto | undefined> | undefined;
  /** The folder's files, read once until files change. */
  async function allFiles(): Promise<ProjectFilesDto> {
    const none = { files: [], left: {} };
    if (!folder || !host) return none;
    fileList ??= commands.runHost<ProjectFilesDto>(HostMethods.findFiles, { root: folder.path });
    return (await fileList) ?? none;
  }

  async function showQuickOpen(): Promise<void> {
    if (!folder) return;
    const { files } = await allFiles();
    const items = files.map((relative) => {
      const index = Math.max(relative.lastIndexOf('/'), relative.lastIndexOf('\\'));
      return {
        label: index >= 0 ? relative.slice(index + 1) : relative,
        description: index >= 0 ? relative.slice(0, index) : undefined,
      };
    });
    showLocalPick(
      'Search files by name',
      items,
      (index) => {
        const relative = files[index];
        if (relative) openFile(relative.split('\\').join('/'));
      },
      { matchOnDescription: true },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Files and notes added by hand (KF D76, D83)

  const making = newFiles({
    quick,
    nextId: () => `local-${++localQuickId}`,
    make: async (method, name, into) => {
      if (!folder || !host) throw new Error('Open a paper first.');
      return host.request<string>(method, { root: folder.path, name, folder: into });
    },
    made: (relPath, kind) => {
      void openMade(relPath);
      if (kind === 'note') void sayWhere(relPath);
    },
  });
  const newNote = (into = paper?.notesFolder ?? '') => folder && host && making.note(into);
  const newFile = (into = '') => folder && host && making.file(into);

  /** Open a file just made as text, with the cursor at its end, and mark it on the left at once. */
  async function openMade(relPath: string): Promise<void> {
    fileList = undefined;
    const listed = readPaper();
    await commands.runHost(HostMethods.openEditor, { uri: uriOf(relPath), viewType: 'default' });
    const end = { line: Number.MAX_SAFE_INTEGER, character: 0 };
    const text = editors.active?.text;
    if (text && relPathOf(text.uri) === relPath) text.select({ anchor: end, active: end });
    await listed;
    panel?.showMade(relPath);
  }

  /** Where a new note is, for a while, with the way to it in the system (KF D134). */
  async function sayWhere(relPath: string): Promise<void> {
    const pressed = await notifications.show(
      { severity: 'info', message: whereNoteIs(relPath), items: [showInOs], modal: false },
      true,
    );
    if (pressed === 0) void commands.run('revealFileInOS', { $uri: uriOf(relPath) });
  }

  async function addNotes(): Promise<void> {
    if (!folder) return;
    const files = await native.chooseNotes();
    if (files.length === 0) return;
    const added = await commands.runHost<string[]>(HostMethods.addNotes, {
      root: folder.path,
      files,
      folder: paper?.notesFolder ?? '',
    });
    if (added?.[0]) openFile(added[0]);
  }

  // ---------------------------------------------------------------------------------------------
  // Texts kept of a file

  /** One listed under Compare with: read, compared with its file, put back into it. */
  async function openKeptText(params: KeptTextParams): Promise<void> {
    const ask = <T>(method: string) =>
      host ? host.request<T>(method, params) : Promise.reject(new Error('Open a paper first.'));
    const read = () => ask<KeptTextDto>(HostMethods.keptText);
    const make = async () =>
      new KeptTextView(params, await read(), {
        read,
        makeRoom: () => ask<KeptBeforePutBack>(HostMethods.keptTextMakeRoom),
        openSource: async (relPath) => {
          await host!.request(HostMethods.openEditor, { uri: uriOf(relPath), viewType: 'default' });
          const text = editors.active?.text;
          await text?.whenReady();
          return text && relPathOf(text.uri) === relPath ? text : undefined;
        },
        save: (uri) => editors.save(uri),
        compareInPdf: () =>
          void commands.run('palimtex.redlineAgainst', { $uri: uriOf(params.document) }, params.id),
        isBack: (relPath) => {
          void readPaper();
          const message = `${baseName(relPath)} has the kept text again. The text it had is kept too, listed under Compare with. ${shortcut('cmdorctrl+z')} takes this back.`;
          void notifications.show({ severity: 'info', message, items: [], modal: false }, true);
        },
        error: (words) => notifications.error(words),
      });
    try {
      await editors.openKeptText(`kept:${params.document}:${params.id}`, make);
    } catch (error) {
      notifications.error(messageOf(error));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Find

  type LookedThrough = Omit<FindPlace, 'giveBack'>;
  /** What ⌘F looks through in each part: what it shows. */
  const toFind: Record<KeysPart, () => LookedThrough | undefined> = {
    left: () =>
      panel && layout.isVisible('sidebar')
        ? { key: 'left', findIn: panel.findIn, before: panel.lists }
        : undefined,
    middle: () => {
      const view = editors.active;
      const findIn = view?.text
        ? view.text.findIn
        : view && view.kind !== 'picture'
          ? (tell: Parameters<FindIn>[0]) => frames.findIn(view.id, tell)
          : undefined;
      return view && findIn && { key: view.id, findIn, before: viewsRoot };
    },
    right: () => {
      const page = side.find();
      return page && { ...page, before: side.bodies };
    },
  };

  /** ⌘F: the part last clicked is looked through. */
  function find(step?: 'next' | 'previous'): void {
    const place = toFind[keysIn]();
    if (place) findBar.open({ ...place, giveBack: keysBack() }, step);
  }

  /** ⌘G and ⇧⌘G: go on with what was looked for last, though the box was closed. */
  function findNext(backwards: boolean): void {
    if (findBar.openIn === undefined) find(backwards ? 'previous' : 'next');
    else findBar.step(backwards);
  }

  /** The keys back to where they are now, once the box closes. */
  function keysBack(): () => void {
    const part = keysIn;
    const frame = keysFrame;
    const had = document.activeElement as HTMLElement | null;
    return () => {
      if (frame) frames.focus(frame);
      else if (had?.isConnected && had !== document.body) had.focus({ preventScroll: true });
      else layout.focusPart(part);
    };
  }

  /** The box closes when what it looks through is not shown any more. */
  function findFollows(): void {
    const { openIn } = findBar;
    if (openIn !== undefined && !Object.values(toFind).some((place) => place()?.key === openIn))
      findBar.close(false);
  }

  // ---------------------------------------------------------------------------------------------
  // The workbench's commands

  const toggle = (part: PartName) => () => layout.toggle(part);
  const local: Record<string, (...args: unknown[]) => unknown> = {
    'workbench.action.files.save': () => editors.save(),
    'workbench.action.files.saveAll': () => editors.saveAll(),
    'palimtex.app.newPaper': () => (papers ? papers.newPaper() : native.newPaper()),
    'workbench.action.files.openFolder': () => native.openFolder(),
    'palimtex.app.openHome': () => native.openHome(),
    'workbench.action.closeActiveEditor': () => closeActive(),
    ...Object.fromEntries(PAPER_VIEWS.map((view) => [view.command, () => showPaperView(view.id)])),
    'workbench.action.showCommands': () => showCommandPalette(),
    'workbench.action.quickOpen': () => showQuickOpen(),
    'workbench.action.toggleSidebarVisibility': toggle('sidebar'),
    'workbench.action.toggleAuxiliaryBar': toggle('auxbar'),
    'palimtex.app.newFile': () => newFile(),
    'palimtex.app.newNote': () => newNote(),
    'palimtex.app.addNotes': () => addNotes(),
    'palimtex.app.plainNotes': () => editors.showNotesPlain(!editors.notesArePlain),
    'workbench.action.nextEditor': () => editors.cycle(1),
    'workbench.action.previousEditor': () => editors.cycle(-1),
    'workbench.action.terminal.new': () => {
      host?.notify(HostMethods.terminalNew, {});
    },
    'workbench.action.terminal.toggleTerminal': () => side.toggleTab('terminal'),
    // VS Code's Show To-dos is a filter of the sidebar; here they have a tab.
    'palimtex.showTodos': () => side.select('todos', true),
    'palimtex.app.toggleAgent': () => side.toggleTab('agent'),
    'palimtex.app.showAgent': (preserveFocus) => side.select('agent', !preserveFocus),
    // From the host, once Ask was pressed on words in Document View or PDF View.
    'palimtex.app.attachPassage': (passage, question, pictures) => {
      side.select('agent', true);
      agent.attach(
        passage as AgentPassage,
        question as string | undefined,
        pictures as CommentPicture[] | undefined,
      );
    },
    // From the host: a picture of the review side, whose panel is too narrow to show it large.
    'palimtex.app.pictureOverWindow': (src, label) => {
      showPictureLarge(src as string, label as string);
    },
    // Chosen from the extension's list of versions to compare with.
    'palimtex.app.openKeptText': (document, id) => {
      const relPath = relPathOf((document as { $uri: UriDto }).$uri);
      if (relPath) return openKeptText({ document: relPath, id: String(id) });
    },
    'palimtex.app.newAgentSession': () => {
      side.select('agent', true);
      agent.newSession();
    },
    'palimtex.app.agentMemory': () => {
      side.select('agent', true);
      agent.open('memory');
    },
    'palimtex.app.agentAccounts': () => {
      side.select('agent', true);
      agent.open('accounts');
    },
    'workbench.action.output.toggleOutput': () => side.toggleTab('output'),
    'workbench.action.reloadWindow': async () => {
      // Not for ever: it is also what starts a host that hangs again.
      const enough = new Promise((resolve) => setTimeout(resolve, 5000));
      const saved = Promise.all(editors.dirtyUris().map(saveByItself));
      await Promise.race([saved.then(() => editors.beingSaved.done()), enough]);
      editors.beingSaved.clear();
      reload();
    },
    'workbench.view.explorer': () => {
      layout.setVisible('sidebar', true);
      panel?.focus();
    },
    'workbench.view.extension.palimtex': () => showView(review.id ?? '', false),
    'palimtex.app.showView': (viewId, preserveFocus) =>
      showView(String(viewId), Boolean(preserveFocus)),
    'palimtex.app.staysOpen': () => held.notGivenUp(),
    'palimtex.app.saveAllAndClose': async () => {
      held.notGivenUp();
      await editors.saveAll();
      await editors.beingSaved.done();
      if (editors.dirtyUris().length === 0) {
        closingAfterSave = true;
        window.close();
      } else await native.closeNotSaved();
    },
    'actions.find': () => find(),
    'editor.action.webvieweditor.showFind': () => find(),
    'palimtex.app.findNext': () => findNext(false),
    'palimtex.app.findPrevious': () => findNext(true),
  };
  for (const [id, handler] of Object.entries(local)) commands.register(id, handler);
  // Scenario runs drive the window through its commands (the page's own world only).
  (window as unknown as { __palimtexWorkbench: unknown }).__palimtexWorkbench = {
    run: (id: string, ...args: unknown[]) => commands.run(id, ...args),
    context: (key: string) => context.get(key),
  };

  async function showView(viewId: string, preserveFocus: boolean): Promise<void> {
    if (viewId !== review.id) return;
    side.select('review', !preserveFocus);
    await review.resolved();
  }

  // ---------------------------------------------------------------------------------------------
  // The view a paper was last in

  const viewKey = folder ? `palimtex.editors:${folder.path}` : undefined;
  let lastView: LastView | undefined;
  let restoring = true;
  function saveView(): void {
    const view = paperViewOf(editors.active);
    if (!viewKey || restoring || !view || !place) return;
    if (lastView?.view === view && uriKey(lastView.uri) === uriKey(place)) return;
    lastView = { view, uri: place };
    try {
      localStorage.setItem(viewKey, JSON.stringify(lastView));
    } catch {
      // not kept
    }
  }

  /** Open on what the paper was last in, else on its first text once it is set up (KF D54). */
  async function openFirstView(read: Promise<void>): Promise<void> {
    try {
      lastView = savedView(JSON.parse(localStorage.getItem(viewKey!) ?? 'null'));
    } catch {
      lastView = undefined;
    }
    // A paper just made is not the one that was in a folder of this name before.
    const last = lastView && !isNew && relPathOf(lastView.uri);
    if (last) {
      showPlace(last, undefined, lastView!.view);
      return;
    }
    await read;
    const document = paper?.documents[0];
    // A paper just made has nothing to track changes against yet: it opens in Editing (KF D59).
    const mode = isNew ? 'editing' : undefined;
    if (document && paper?.setUp && !editors.active)
      showPlace(firstPlace(document), undefined, 'document', mode);
  }

  if (!folder) {
    restoring = false;
    editors.report();
    if (isNew) papers?.newPaper();
    return;
  }

  // ---------------------------------------------------------------------------------------------
  // The host

  host = await connectHost();
  commands.host = host;
  frames.host = host;
  registerHostHandlers(host);
  if (panel)
    connectLeftSide({
      rpc: host,
      layout,
      panel,
      editors,
      relPathOf,
      readPaper: () => void readPaper(),
    });
  native.onHostExited(({ code }) => {
    editors.beingSaved.clear();
    void notifications
      .show({
        severity: 'error',
        message: `PalimTeX’s extension host stopped (exit code ${code}). Reload the window to start it again.`,
        items: ['Reload Window'],
        modal: false,
      })
      .then((choice) => {
        if (choice === 0) reload();
      });
  });

  function registerHostHandlers(rpc: RpcEndpoint): void {
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => notifications.show(p));
    rpc.handle(WorkbenchMethods.openText, (p: OpenTextParams) => editors.openText(p));
    rpc.handle(WorkbenchMethods.executeCommand, async (p: { id: string; args?: unknown[] }) => {
      if (!commands.hasLocal(p.id)) throw new Error(`command '${p.id}' not found`);
      return commands.run(p.id, ...(p.args ?? []));
    });
    rpc.on(WorkbenchMethods.webviewCreate, (p: WebviewCreateParams) => {
      if (p.placement.kind === 'view') {
        frames.create(p);
        review.attach(p.id);
      } else {
        const claimed = pageTabs.find(([, tab]) => tab.claim(p));
        if (claimed) side.select(claimed[0], !p.placement.preserveFocus);
        else editors.openWebview(p);
      }
    });
    rpc.on(WorkbenchMethods.webviewHtml, (p: WebviewHtmlParams) => void frames.setHtml(p));
    rpc.on(WorkbenchMethods.webviewOptions, (p: { id: string; options: WebviewOptionsDto }) =>
      frames.setOptions(p.id, p.options),
    );
    rpc.on(WorkbenchMethods.webviewTitle, (p: { id: string; title: string }) =>
      editors.setTitle(p.id, p.title),
    );
    rpc.on(WorkbenchMethods.webviewPost, (p: { id: string; message: unknown }) =>
      frames.post(p.id, p.message),
    );
    rpc.on(
      WorkbenchMethods.webviewReveal,
      (p: { id: string; group?: GroupTarget; preserveFocus: boolean }) => {
        const shownIn = pageTabOf(p.id);
        if (review.owns(p.id)) void showView(review.id ?? '', p.preserveFocus);
        else if (shownIn) side.select(shownIn[0], !p.preserveFocus);
        else editors.reveal(p.id, p.group, p.preserveFocus);
      },
    );
    rpc.on(WorkbenchMethods.webviewDispose, (p: { id: string }) => {
      const inSidePanel = pageTabOf(p.id) !== undefined;
      for (const [, tab] of pageTabs) tab.disposed(p.id);
      if (!inSidePanel) editors.disposeWebview(p.id);
    });
    rpc.on(WorkbenchMethods.docSaving, (p: { uri: UriDto; saving: boolean }) =>
      editors.beingSaved.mark(uriKey(p.uri), p.saving),
    );
    rpc.on(WorkbenchMethods.docDirty, (p: { uri: UriDto; dirty: boolean }) => {
      if (!p.dirty) notifications.saved(p.uri.path);
    });
    rpc.on(WorkbenchMethods.docUpdates, (p: { uri: UriDto }) => {
      const changed = relPathOf(p.uri);
      if (changed) editors.refreshKeptText(changed);
    });
    rpc.on(WorkbenchMethods.docReadOnly, (p: { uri: UriDto; why?: string }) =>
      editors.markReadOnly(p.uri, p.why),
    );
    rpc.handle(WorkbenchMethods.docWhoseText, (p: { uri: UriDto; kept: boolean }) =>
      editors.beingSaved.whileAsked(uriKey(p.uri), () =>
        askWhoseText(baseName(p.uri.path), p.kept, native.messageBox),
      ),
    );
    rpc.on(WorkbenchMethods.editorSelect, (p: { editorId: string; selections: SelectionDto[] }) => {
      const selection = p.selections[0];
      if (selection) editors.view(p.editorId)?.text?.select(selection);
    });
    rpc.on(WorkbenchMethods.editorReveal, (p: { editorId: string; range: RangeDto }) =>
      editors.view(p.editorId)?.text?.reveal(p.range),
    );
    rpc.on(WorkbenchMethods.quickInputShow, (state: QuickInputState) =>
      quick.show(state, hostController(state.id)),
    );
    rpc.on(WorkbenchMethods.quickInputHide, (p: { id: string }) => quick.hide(p.id));
    rpc.on(WorkbenchMethods.progressStart, (p: ProgressStartParams) =>
      notifications.progressStart(p, () => rpc.notify(HostMethods.progressCancel, { id: p.id })),
    );
    rpc.on(WorkbenchMethods.progressReport, (p: ProgressReportParams) =>
      notifications.progressReport(p),
    );
    rpc.on(WorkbenchMethods.progressEnd, (p: { id: string }) => notifications.progressEnd(p.id));
    rpc.on(WorkbenchMethods.outputAppend, (p: { name: string; text: string }) =>
      output.append(p.name, p.text),
    );
    rpc.on(WorkbenchMethods.outputReplace, (p: { name: string; text: string }) =>
      output.replace(p.name, p.text),
    );
    rpc.on(WorkbenchMethods.outputShow, (p: { name: string; preserveFocus: boolean }) => {
      output.show(p.name);
      side.select('output', !p.preserveFocus);
    });
    rpc.on(WorkbenchMethods.terminalCreate, (p: TerminalCreateParams) => terminals.create(p));
    rpc.on(WorkbenchMethods.terminalData, (p: { id: string; data: string }) =>
      terminals.data(p.id, p.data),
    );
    // A terminal shown (Send to Agent's agent) opens the right panel's Terminal tab (KF D55).
    rpc.on(WorkbenchMethods.terminalShow, (p: { id: string; preserveFocus: boolean }) => {
      terminals.showTerminal(p.id, false);
      side.select('terminal', !p.preserveFocus);
    });
    rpc.on(WorkbenchMethods.terminalExit, (p: { id: string; code?: number }) =>
      terminals.exited(p.id, p.code),
    );
    rpc.on(WorkbenchMethods.terminalDispose, (p: { id: string }) => terminals.dispose(p.id));
    rpc.on(WorkbenchMethods.contextSet, (p: { key: string; value: ContextValue }) =>
      context.set(p.key, p.value),
    );
    rpc.on(WorkbenchMethods.sideTabs, (tabs: SideTabChoice[]) => side.setTabs(tabs));
    rpc.on(WorkbenchMethods.saving, (choice: Saving) => (saving = choice));
    rpc.on(WorkbenchMethods.refreshSays, (says: RefreshSaysDto) => header.refreshSays(says));
    rpc.on(WorkbenchMethods.dictate, (p: { at?: DictationPlace }) => dictate(p.at));
    rpc.on(WorkbenchMethods.dictationStop, (p: { why: string }) => dictation.drop(p.why));
    rpc.on(WorkbenchMethods.agentState, (state: AgentStateDto) => agent.setState(state));
    rpc.on(WorkbenchMethods.agentItem, (p: { conversation: string; item: AgentItem }) =>
      agent.setItem(p.conversation, p.item),
    );
    rpc.on(WorkbenchMethods.agentMemory, () => agent.memoryChanged());
    rpc.on(WorkbenchMethods.filesChanged, (p: { dirs: string[] }) => {
      fileList = undefined;
      panel?.forgetPictures(p.dirs);
      if (pictures.forget(p.dirs)) editors.refreshPictures();
      editors.refreshKeptText();
      void readPaper();
    });
    rpc.on(WorkbenchMethods.hostLog, (p: { level: string; message: string }) => {
      if (p.level === 'error') notifications.error(p.message);
      else console.log(p.message);
    });
  }

  const ready = await host.request<HostReadyParams>(HostMethods.ready);
  contributions = ready.contributions;
  commands.hostCommands = new Set(ready.commands);
  keybindings.addContributions(ready.contributions);
  review.configure(ready.contributions);
  side.refreshToolbar('review');
  for (const name of ['sidebar', 'auxbar'] as const)
    context.set(`${name}Visible`, layout.isVisible(name));
  side.visibilityChanged();
  const read = readPaper();
  restoring = false;
  editors.report();
  await openFirstView(read);
}

/** A file of the folder from its relative path (always written with `/`). */
function joinPath(folder: string, relPath: string, platform: NodeJS.Platform): string {
  const sep = platform === 'win32' ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${sep}${relPath.split('/').join(sep)}`;
}

function menuTitle(title: string): string {
  return stripIcons(title.replace(/^PalimTeX:\s*/, ''));
}

function readRecent(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_COMMANDS_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeRecent(id: string): void {
  try {
    const recent = [id, ...readRecent().filter((other) => other !== id)].slice(0, 5);
    localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(recent));
  } catch {
    // not kept
  }
}

start().catch((error: unknown) => {
  console.error(error);
  document.body.textContent = `PalimTeX could not start: ${error instanceof Error ? error.message : String(error)}`;
});
