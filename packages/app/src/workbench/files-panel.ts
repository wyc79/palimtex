/**
 * The left side's other view: the folder as it is, folders and files (KF D76), for what the
 * paper's own list does not name. Built from the list Go to File has; a click opens a file in
 * the middle. Also the rows and the file menu both views are made of.
 */
import type { MenuItemDto, ProjectFilesDto } from '../shared/protocol.js';
import { h, icon } from './dom.js';
import { baseName } from './labels.js';
import { readList, writeList } from './stored.js';

export interface Folder {
  name: string;
  /** Its path in the paper's folder, with `/`; empty for that folder itself. */
  path: string;
  folders: Folder[];
  /** Paths of its files. */
  files: string[];
  /** How many more files it has than are listed (KF D80). */
  left?: number;
}

/** PalimTeX's records and renders: listed last, they are seldom what is looked for. */
const OWN_FOLDERS = new Set(['palimtex', 'rendered_pdfs']);

/** The folders files are in, from their paths (either slash). Folders without files are not known. */
export function folderTree(
  files: readonly string[],
  left: Readonly<Record<string, number>> = {},
): Folder {
  const root: Folder = { name: '', path: '', folders: [], files: [] };
  const known = new Map<string, Folder>([['', root]]);
  const folderAt = (path: string): Folder => {
    const found = known.get(path);
    if (found) return found;
    const folder = { name: baseName(path), path, folders: [], files: [] };
    known.set(path, folder);
    folderAt(path.split('/').slice(0, -1).join('/')).folders.push(folder);
    return folder;
  };
  for (const file of files) {
    const path = file.split('\\').join('/');
    folderAt(path.split('/').slice(0, -1).join('/')).files.push(path);
  }
  for (const [path, count] of Object.entries(left)) folderAt(path).left = count;
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  for (const folder of known.values()) {
    folder.files.sort((a, b) => byName(baseName(a), baseName(b)));
    folder.folders.sort(
      (a, b) =>
        Number(OWN_FOLDERS.has(a.path)) - Number(OWN_FOLDERS.has(b.path)) || byName(a.name, b.name),
    );
  }
  return root;
}

export interface RowOptions {
  label: string;
  title?: string;
  file?: string;
  from?: number;
  level?: number;
  leading?: Element;
  detail?: string;
  class?: string;
  onclick(): void;
  menu?(): MenuItemDto[];
  choose?(id: string): void;
}

export type PopupMenu = (items: MenuItemDto[], x: number, y: number) => Promise<string | undefined>;

/** A row of the left side: a name, what is beside it, and its menu. */
export function panelRow(options: RowOptions, popupMenu: PopupMenu): HTMLButtonElement {
  const row = h(
    'button',
    {
      class: `row ${options.class ?? ''}`.trim(),
      title: options.title ?? options.label,
      dataset: {
        ...(options.file ? { file: options.file } : {}),
        ...(options.from !== undefined ? { from: String(options.from) } : {}),
        level: String(Math.min(options.level ?? 0, 3)),
      },
      onclick: options.onclick,
    },
    options.leading ?? null,
    h('span', { class: 'row-label' }, options.label),
    h('span', { class: 'unsaved-dot', title: 'Unsaved changes' }),
    options.detail ? h('span', { class: 'row-detail' }, options.detail) : null,
  );
  if (options.menu) {
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void popupMenu(options.menu!(), event.clientX, event.clientY).then((id) => {
        if (id) options.choose?.(id);
      });
    });
  }
  return row;
}

export interface FilesPanelDeps {
  folder: { path: string };
  popupMenu: PopupMenu;
  files(): Promise<ProjectFilesDto>;
  openFile(relPath: string): void;
  newNote(folder: string): void;
  newFile(folder: string): void;
  /** The menu of a file or folder: where it is, its path. */
  fileMenu(relPath: string): Required<Pick<RowOptions, 'menu' | 'choose'>>;
}

export class FilesPanel {
  readonly element = h('div', { class: 'files-tree', tabIndex: -1 });
  private tree: Folder | undefined;
  private readonly unfolded: Set<string>;
  private readonly unfoldedKey: string;
  private active: string | undefined;
  /** The file the list was last scrolled to; it is scrolled only for another one (KF D125). */
  private shownFile: string | undefined;
  private unsaved = new Set<string>();
  /** Whether a name has what ⌘F looks for, while it does. */
  private isFound: (name: string) => boolean = () => false;

  constructor(private readonly deps: FilesPanelDeps) {
    this.unfoldedKey = `palimtex.unfoldedFolders:${deps.folder.path}`;
    this.unfolded = new Set(readList(this.unfoldedKey));
  }

  /** List the folder as it is now. */
  async refresh(): Promise<void> {
    const { files, left } = await this.deps.files();
    this.tree = folderTree(files, left);
    this.render();
  }

  /** The file in the middle: its row is marked, and its folders are open. */
  setActive(relPath: string | undefined): void {
    if (relPath === this.active) return;
    this.active = relPath;
    if (this.unfoldTo(relPath)) this.render();
    else this.mark();
  }

  /** Open the folders something is in; whether one was not. */
  private unfoldTo(relPath: string | undefined): boolean {
    const parts = relPath?.split('/').slice(0, -1) ?? [];
    const folders = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
    if (folders.every((folder) => this.unfolded.has(folder))) return false;
    for (const folder of folders) this.unfolded.add(folder);
    return true;
  }

  /** ⌘F: folders are open while something in them is found; then as before, but to the row `at`. */
  look(isFound: (name: string) => boolean, at?: Element): void {
    this.isFound = isFound;
    const row = at?.closest<HTMLElement>('.row');
    if (row && this.element.contains(row)) this.unfoldTo(row.dataset.file ?? row.dataset.folder);
    this.render();
  }

  private isFoundIn(folder: Folder): boolean {
    return (
      folder.files.some((file) => this.isFound(baseName(file))) ||
      folder.folders.some((inner) => this.isFound(inner.name) || this.isFoundIn(inner))
    );
  }

  setUnsaved(relPaths: ReadonlySet<string>): void {
    this.unsaved = new Set(relPaths);
    this.mark();
  }

  private fold(path: string, open: boolean): void {
    if (open) this.unfolded.add(path);
    else this.unfolded.delete(path);
    writeList(this.unfoldedKey, [...this.unfolded]);
    this.render();
    this.element.querySelector<HTMLElement>(`[data-folder="${CSS.escape(path)}"]`)?.focus();
  }

  private render(): void {
    if (!this.tree) return;
    const rows = this.rowsOf(this.tree, 0);
    this.element.replaceChildren(
      ...(rows.length > 0 ? rows : [h('p', { class: 'note' }, 'This folder is empty.')]),
    );
    this.mark();
  }

  private rowsOf(folder: Folder, level: number): HTMLElement[] {
    const indent = (row: HTMLElement) => {
      row.style.paddingLeft = `${8 + level * 16}px`;
      return row;
    };
    return [
      ...folder.folders.flatMap((inner) => {
        const open = this.unfolded.has(inner.path) || this.isFoundIn(inner);
        const row = indent(
          panelRow(
            {
              label: inner.name,
              title: inner.path,
              class: 'folder',
              leading: icon('chevronRight', 14),
              onclick: () => this.fold(inner.path, !this.unfolded.has(inner.path)),
              ...this.menuIn(inner.path, inner.path),
            },
            this.deps.popupMenu,
          ),
        );
        row.dataset.folder = inner.path;
        row.setAttribute('aria-expanded', String(open));
        return [row, ...(open ? this.rowsOf(inner, level + 1) : [])];
      }),
      ...folder.files.map((file) =>
        indent(
          panelRow(
            {
              label: baseName(file),
              title: file,
              file,
              class: 'file',
              onclick: () => this.deps.openFile(file),
              ...this.menuIn(file, file.split('/').slice(0, -1).join('/')),
            },
            this.deps.popupMenu,
          ),
        ),
      ),
      ...(folder.left
        ? [
            indent(
              h('p', { class: 'more' }, `and ${folder.left.toLocaleString('en-US')} more files`),
            ),
          ]
        : []),
    ];
  }

  /** A row's menu: making something in its folder, then what its file or folder has. */
  private menuIn(path: string, folder: string): Pick<RowOptions, 'menu' | 'choose'> {
    const { menu, choose } = this.deps.fileMenu(path);
    return {
      menu: () => [
        { id: 'newFile', label: 'New File Here…' },
        { id: 'newNote', label: 'New Note Here…' },
        { type: 'separator' },
        ...menu(),
      ],
      choose: (id) => {
        if (id === 'newFile') this.deps.newFile(folder);
        else if (id === 'newNote') this.deps.newNote(folder);
        else choose(id);
      },
    };
  }

  /** Left and Right fold and unfold a folder; Left on a file goes to its folder. */
  onKey(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const row = (event.target as HTMLElement).closest<HTMLElement>('.row');
    if (!row) return;
    event.preventDefault();
    const { folder, file } = row.dataset;
    const right = event.key === 'ArrowRight';
    if (folder !== undefined && this.unfolded.has(folder) !== right) {
      this.fold(folder, right);
      return;
    }
    if (right) return;
    const parent = (folder ?? file ?? '').split('/').slice(0, -1).join('/');
    this.element.querySelector<HTMLElement>(`[data-folder="${CSS.escape(parent)}"]`)?.focus();
  }

  private mark(): void {
    for (const row of this.element.querySelectorAll<HTMLElement>('.row[data-file]')) {
      row.classList.toggle('unsaved', this.unsaved.has(row.dataset.file!));
      row.classList.toggle('active', row.dataset.file === this.active);
    }
    this.reveal();
  }

  /** Bring the open file's row into sight, once, as soon as the list is. */
  reveal(): void {
    if (this.active === this.shownFile) return;
    const row = this.element.querySelector<HTMLElement>('.row.active');
    if (!row?.offsetParent) return;
    this.shownFile = this.active;
    row.scrollIntoView({ block: 'nearest' });
  }
}
