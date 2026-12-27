/**
 * The application menu, written once for every OS (`CmdOrCtrl`). Choosing an item sends its
 * command to the focused window's workbench, which runs it (a workbench command or one of the
 * extension's). The Review menu lists PalimTeX's main commands from the extension's manifest.
 */
import { Menu, shell, type BaseWindow, type MenuItemConstructorOptions } from 'electron';
import { commandLabel, type Contributions } from '../shared/contributions.js';
import type { RecentPaper } from '../shared/protocol.js';
import { APP_KEYBINDINGS } from '../shared/keybindings.js';
import { PAPER_VIEWS } from '../shared/paper-views.js';

export interface MenuActions {
  runCommand(window: BaseWindow | undefined, command: string): void;
  openFolder(window: BaseWindow | undefined): void;
  openRecent(folder: string): void;
  openHome(): void;
  newPaper(): void;
  recent(): RecentPaper[];
  repositoryUrl: string;
}

/** The Review menu's commands, in order; `-` is a separator. */
const REVIEW_COMMANDS = [
  'palimtex.renderPdf',
  'palimtex.openPdfView',
  'palimtex.openDocumentView',
  'palimtex.openRawSource',
  '-',
  'palimtex.refresh',
  'palimtex.sendToAgent',
  'palimtex.openReviewThreads',
  'palimtex.showTodos',
  '-',
  'palimtex.addCheckpoint',
  'palimtex.redlineAgainst',
  'palimtex.exportSubmission',
  '-',
  'palimtex.initializeProject',
  'palimtex.chooseRootDocuments',
  'palimtex.connectBibliography',
  'palimtex.tidyProjectFolders',
];

/** Strip the `PalimTeX: ` prefix the palette uses; the menu already says where it is. */
function menuLabel(title: string): string {
  return title.replace(/^PalimTeX:\s*/, '');
}

export function buildApplicationMenu(
  contributions: Contributions | undefined,
  actions: MenuActions,
): void {
  const isMac = process.platform === 'darwin';
  const run = (command: string) => (_item: unknown, window: BaseWindow | undefined) =>
    actions.runCommand(window ?? undefined, command);
  /** A command with its workbench shortcut shown but handled by the workbench (so views keep theirs). */
  const shown = (command: string) => ({
    accelerator: APP_KEYBINDINGS.find((binding) => binding.command === command)!.key,
    registerAccelerator: false,
    click: run(command),
  });

  const byId = new Map(
    (contributions?.commands ?? []).map((command) => [command.command, command]),
  );
  const reviewItems: MenuItemConstructorOptions[] = [];
  for (const id of REVIEW_COMMANDS) {
    if (id === '-') {
      if (reviewItems.length > 0 && reviewItems.at(-1)?.type !== 'separator')
        reviewItems.push({ type: 'separator' });
      continue;
    }
    const command = byId.get(id);
    const hasKey = APP_KEYBINDINGS.some((binding) => binding.command === id);
    if (command)
      reviewItems.push({
        label: menuLabel(commandLabel(command)),
        ...(hasKey ? shown(id) : { click: run(id) }),
      });
  }
  const todoItems = (contributions?.menus['palimtex.addTodo'] ?? [])
    .map((item) => (item.command ? byId.get(item.command) : undefined))
    .filter((command) => command !== undefined)
    .map((command) => ({ label: command.title, click: run(command.command) }));
  if (todoItems.length > 0) {
    reviewItems.splice(
      reviewItems.findIndex((item) => item.label?.startsWith('Add Checkpoint')),
      0,
      {
        label: 'Add To-do',
        submenu: todoItems,
      },
    );
  }

  const recent = actions.recent();
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'PalimTeX',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              {
                label: 'Settings…',
                accelerator: 'CmdOrCtrl+,',
                click: run('palimtex.openSettings'),
              },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Paper…', accelerator: 'CmdOrCtrl+N', click: () => actions.newPaper() },
        { label: 'Papers', accelerator: 'CmdOrCtrl+Shift+N', click: () => actions.openHome() },
        {
          label: 'Open Paper…',
          accelerator: 'CmdOrCtrl+O',
          click: (_i, w) => actions.openFolder(w ?? undefined),
        },
        {
          label: 'Open Recent',
          submenu:
            recent.length > 0
              ? recent.map(({ folder, title }) => ({
                  label: title ?? folder,
                  toolTip: folder,
                  click: () => actions.openRecent(folder),
                }))
              : [{ label: 'No Recent Papers', enabled: false }],
        },
        { type: 'separator' },
        { label: 'New File…', click: run('palimtex.app.newFile') },
        { label: 'New Note…', click: run('palimtex.app.newNote') },
        { label: 'Add Markdown Files…', click: run('palimtex.app.addNotes') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: run('workbench.action.files.save') },
        {
          label: 'Close',
          accelerator: 'CmdOrCtrl+W',
          click: run('workbench.action.closeActiveEditor'),
        },
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' },
        ...(isMac ? [] : [{ type: 'separator' } as const, { role: 'quit' } as const]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find', ...shown('actions.find') },
        { label: 'Find Next', ...shown('palimtex.app.findNext') },
        { label: 'Find Previous', ...shown('palimtex.app.findPrevious') },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Command Palette…',
          accelerator: 'CmdOrCtrl+Shift+P',
          click: run('workbench.action.showCommands'),
        },
        {
          label: 'Go to File…',
          accelerator: 'CmdOrCtrl+P',
          click: run('workbench.action.quickOpen'),
        },
        { type: 'separator' },
        ...PAPER_VIEWS.map((view): MenuItemConstructorOptions => ({
          label: view.label,
          ...shown(view.command),
        })),
        { type: 'separator' },
        {
          label: 'Contents',
          ...shown('workbench.action.toggleSidebarVisibility'),
        },
        {
          label: 'Right Panel',
          ...shown('workbench.action.toggleAuxiliaryBar'),
        },
        {
          label: 'Agent',
          ...shown('palimtex.app.toggleAgent'),
        },
        {
          label: 'Terminal',
          ...shown('workbench.action.terminal.toggleTerminal'),
        },
        {
          label: 'Output',
          click: run('workbench.action.output.toggleOutput'),
        },
        {
          label: 'New Terminal',
          accelerator: 'Ctrl+Shift+`',
          click: run('workbench.action.terminal.new'),
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Review',
      submenu:
        reviewItems.length > 0 ? reviewItems : [{ label: 'Open a paper first', enabled: false }],
    },
    {
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' } as const, { role: 'front' } as const] : []),
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'PalimTeX on GitHub',
          click: () => void shell.openExternal(actions.repositoryUrl),
        },
        {
          label: 'Report an Issue',
          click: () => void shell.openExternal(`${actions.repositoryUrl}/issues`),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
