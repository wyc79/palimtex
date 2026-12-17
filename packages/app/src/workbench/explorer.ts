/**
 * Files: the open folder as a tree, listed a folder at a time by the host. A click opens the
 * file in its default editor (Document View for `.tex`, PDF View for `.pdf`, else source).
 */
import { URI } from 'vscode-uri';
import type { Contributions } from '../shared/contributions.js';
import {
  HostMethods,
  type FileEntryDto,
  type MenuItemDto,
  type UriDto,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { whenHolds, type ContextValue } from '../shared/when.js';
import type { CommandService, ContextKeys } from './commands.js';
import { glyph, h } from './dom.js';
import { native } from './bridge.js';

interface Node {
  entry: FileEntryDto;
  depth: number;
  row: HTMLDivElement;
  children?: HTMLDivElement;
  expanded: boolean;
}

export function fileUri(path: string): UriDto {
  const uri = URI.file(path);
  return { scheme: uri.scheme, authority: uri.authority, path: uri.path, query: '', fragment: '' };
}

export class Explorer {
  readonly element: HTMLDivElement;
  private readonly tree: HTMLDivElement;
  private readonly nodes = new Map<string, Node>();
  private readonly expanded: Set<string>;
  private activePath: string | undefined;
  private readonly storageKey: string;

  constructor(
    private readonly folder: { name: string; path: string },
    private readonly host: RpcEndpoint,
    private readonly commands: CommandService,
    private readonly context: ContextKeys,
    private readonly contributions: () => Contributions | undefined,
  ) {
    this.storageKey = `palimtex.explorer:${folder.path}`;
    this.expanded = new Set(readList(this.storageKey));
    this.tree = h('div', { class: 'tree', role: 'tree', tabindex: 0 });
    this.element = h(
      'div',
      { class: 'explorer' },
      h(
        'div',
        { class: 'part-header' },
        h('span', { class: 'part-title' }, folder.name),
        h(
          'button',
          {
            class: 'action-button icon',
            title: 'Refresh',
            onclick: () => void this.refresh([folder.path]),
          },
          '⟳',
        ),
      ),
      this.tree,
    );
    this.tree.addEventListener('keydown', (event) => this.onKey(event));
    void this.list(folder.path, this.tree, 0);
  }

  private async list(dir: string, into: HTMLElement, depth: number): Promise<void> {
    const entries = await this.host.request<FileEntryDto[]>(HostMethods.listFiles, { dir });
    const rows: HTMLElement[] = [];
    for (const entry of entries) {
      const previous = this.nodes.get(entry.path);
      const node: Node = previous ?? {
        entry,
        depth,
        row: this.row(entry, depth),
        expanded: false,
      };
      node.entry = entry;
      this.nodes.set(entry.path, node);
      rows.push(node.row);
      if (entry.isDirectory) {
        node.children ??= h('div', { class: 'tree-children', role: 'group' });
        rows.push(node.children);
        if (this.expanded.has(entry.path) && !node.expanded) {
          node.expanded = true;
          node.row.classList.add('expanded');
          void this.list(entry.path, node.children, depth + 1);
        }
      }
    }
    // Forget rows for files that went away.
    const present = new Set(entries.map((entry) => entry.path));
    for (const path of [...this.nodes.keys()]) {
      if (parentOf(path) === dir && !present.has(path)) this.nodes.delete(path);
    }
    into.replaceChildren(...rows);
    this.markActive();
  }

  private row(entry: FileEntryDto, depth: number): HTMLDivElement {
    const twisty = h('span', { class: 'twisty' }, entry.isDirectory ? glyph.chevronRight : '');
    const row = h(
      'div',
      {
        class: `tree-row ${entry.isDirectory ? 'folder' : 'file'}`,
        role: 'treeitem',
        title: entry.path,
        style: { paddingLeft: `${8 + depth * 12}px` },
        dataset: { path: entry.path, ext: extOf(entry.name) },
      },
      twisty,
      h('span', { class: 'tree-label' }, entry.name),
    );
    row.addEventListener('click', () => this.activate(entry.path, false));
    row.addEventListener('dblclick', () => {
      if (!entry.isDirectory) void this.open(entry.path, { preserveFocus: false });
    });
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      void this.menu(entry, event.clientX, event.clientY);
    });
    return row;
  }

  private activate(path: string, keyboard: boolean): void {
    const node = this.nodes.get(path);
    if (!node) return;
    this.select(path);
    if (node.entry.isDirectory) void this.toggle(node);
    else void this.open(path, { preserveFocus: keyboard });
  }

  private select(path: string): void {
    for (const row of this.tree.querySelectorAll('.tree-row.selected'))
      row.classList.remove('selected');
    this.nodes.get(path)?.row.classList.add('selected');
  }

  private async toggle(node: Node): Promise<void> {
    node.expanded = !node.expanded;
    node.row.classList.toggle('expanded', node.expanded);
    if (node.expanded) {
      this.expanded.add(node.entry.path);
      if (node.children) await this.list(node.entry.path, node.children, node.depth + 1);
    } else {
      this.expanded.delete(node.entry.path);
      node.children?.replaceChildren();
    }
    writeList(this.storageKey, [...this.expanded]);
  }

  async open(
    path: string,
    options: { preserveFocus?: boolean; viewType?: string; group?: 'beside' },
  ) {
    await this.commands.runHost(HostMethods.openEditor, {
      uri: fileUri(path),
      viewType: options.viewType,
      group: options.group,
      preserveFocus: options.preserveFocus ?? false,
    });
  }

  /** The host saw files change in these folders. */
  async refresh(dirs: string[]): Promise<void> {
    for (const dir of new Set(dirs)) {
      if (dir === this.folder.path) await this.list(dir, this.tree, 0);
      else {
        const node = this.nodes.get(dir);
        if (node?.expanded && node.children) await this.list(dir, node.children, node.depth + 1);
      }
    }
  }

  /** Highlight the file the active editor shows. */
  setActive(path: string | undefined): void {
    this.activePath = path;
    this.markActive();
  }

  private markActive(): void {
    for (const row of this.tree.querySelectorAll('.tree-row.active'))
      row.classList.remove('active');
    if (this.activePath) this.nodes.get(this.activePath)?.row.classList.add('active');
  }

  private onKey(event: KeyboardEvent): void {
    const rows = [...this.tree.querySelectorAll<HTMLDivElement>('.tree-row')].filter(
      (row) => row.offsetParent !== null,
    );
    const current = this.tree.querySelector<HTMLDivElement>('.tree-row.selected');
    const index = current ? rows.indexOf(current) : -1;
    const go = (row: HTMLDivElement | undefined) => {
      if (!row?.dataset.path) return;
      this.select(row.dataset.path);
      row.scrollIntoView({ block: 'nearest' });
    };
    if (event.key === 'ArrowDown') go(rows[Math.min(rows.length - 1, index + 1)]);
    else if (event.key === 'ArrowUp') go(rows[Math.max(0, index - 1)]);
    else if (event.key === 'Enter' && current?.dataset.path)
      this.activate(current.dataset.path, true);
    else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && current?.dataset.path) {
      const node = this.nodes.get(current.dataset.path);
      if (node?.entry.isDirectory && node.expanded === (event.key === 'ArrowLeft'))
        void this.toggle(node);
    } else return;
    event.preventDefault();
  }

  private async menu(entry: FileEntryDto, x: number, y: number): Promise<void> {
    this.select(entry.path);
    const contributions = this.contributions();
    const ext = extOf(entry.name);
    const own: Record<string, ContextValue> = {
      explorerResourceIsFolder: entry.isDirectory,
      resourceFilename: entry.name,
      resourceExtname: ext,
      resourceLangId: ext === '.tex' ? 'latex' : ext === '.bib' ? 'bibtex' : 'plaintext',
      resource: fileUri(entry.path).path,
    };
    const lookup = (key: string): ContextValue =>
      key in own ? own[key] : this.context.lookup(key);
    const items: MenuItemDto[] = [];
    if (!entry.isDirectory) {
      items.push({ id: 'open:side', label: 'Open to the Side' });
      if (ext === '.tex') items.push({ id: 'open:source', label: 'Open as Source Text' });
      if (ext === '.tex' || ext === '.pdf')
        items.push({ id: 'open:default', label: 'Open in PalimTeX View' });
      items.push({ type: 'separator' });
    }
    items.push(
      {
        id: 'reveal',
        label: navigator.userAgent.includes('Windows')
          ? 'Reveal in File Explorer'
          : 'Reveal in Finder',
      },
      { id: 'copyPath', label: 'Copy Path' },
    );
    const contributed = (contributions?.menus['explorer/context'] ?? []).filter(
      (item) => item.command && whenHolds(item.when, lookup),
    );
    if (contributed.length > 0) {
      items.push({ type: 'separator' });
      for (const item of contributed) {
        const command = contributions?.commands.find((c) => c.command === item.command);
        if (command)
          items.push({
            id: `cmd:${command.command}`,
            label: command.title.replace(/^PalimTeX:\s*/, ''),
          });
      }
    }
    const chosen = await native.popupMenu(items, x, y);
    if (!chosen) return;
    if (chosen === 'open:side') await this.open(entry.path, { group: 'beside' });
    else if (chosen === 'open:source') await this.open(entry.path, { viewType: 'default' });
    else if (chosen === 'open:default') await this.open(entry.path, {});
    else if (chosen === 'reveal')
      await this.commands.run('revealFileInOS', { $uri: fileUri(entry.path) });
    else if (chosen === 'copyPath') await navigator.clipboard.writeText(entry.path);
    else if (chosen.startsWith('cmd:'))
      await this.commands.run(chosen.slice(4), { $uri: fileUri(entry.path) });
  }
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function parentOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > 0 ? path.slice(0, index) : path;
}

function readList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]') as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeList(key: string, values: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(values));
  } catch {
    // not kept
  }
}
