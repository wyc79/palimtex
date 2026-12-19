/**
 * The left side: the paper, not its folder. Its title (a menu of other papers), Go to File, its
 * documents when it has several, then the document's contents with a change bar beside each
 * section that has suggestions and the number of comments, its figures, its references, the
 * versions it can be compared with, and the folder's Markdown notes. The host reads all of it
 * (`paper.read`); a click shows the place in the view the person is in.
 */
import { URI } from 'vscode-uri';
import type { PaperView } from '../shared/paper-views.js';
import type {
  MenuItemDto,
  PaperDocumentDto,
  PaperDto,
  PaperFigureDto,
  PaperPlaceDto,
  PaperVersionDto,
  UriDto,
} from '../shared/protocol.js';
import { native } from './bridge.js';
import { h, icon, iconButton } from './dom.js';
import { baseName, count, dayLabel } from './labels.js';

export function fileUri(path: string): UriDto {
  const uri = URI.file(path);
  return { scheme: uri.scheme, authority: uri.authority, path: uri.path, query: '', fragment: '' };
}

export interface PaperPanelDeps {
  folder: { name: string; path: string };
  /** A file of the paper from its relative path. */
  uriOf(relPath: string): UriDto;
  /** Show a place of the paper, in the view the person is in or the one given. */
  showPlace(relPath: string, from?: number, to?: number, view?: PaperView): void;
  openFile(relPath: string): void;
  compareWith(document: string, against?: string): void;
  saveVersion(): void;
  revealInOs(relPath: string): void;
  goToFile(): void;
  paperMenu(x: number, y: number): void;
  /** A key's label on this platform. */
  shortcut(key: string): string;
}

/** The sections a person folded, kept for every paper. */
const FOLDED_KEY = 'palimtex.foldedSections';
/** Rows shown before "Show all" in the sections that can be long. */
const FIGURES_LISTED = 6;
const VERSIONS_LISTED = 4;
const NOTES_LISTED = 5;

export class PaperPanel {
  readonly element: HTMLDivElement;
  private readonly title: HTMLSpanElement;
  private readonly sections: HTMLDivElement;
  private paper: PaperDto | undefined;
  private document: string | undefined;
  private active: { file: string; from?: number } | undefined;
  private placeMarked = true;
  private unsaved = new Set<string>();
  private readonly folded: Set<string>;
  private readonly unfoldedLists = new Set<string>();
  private readonly thumbnails = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: PaperPanelDeps) {
    this.folded = new Set(readList(FOLDED_KEY));
    this.title = h('span', { class: 'paper-title' }, deps.folder.name);
    const name = h(
      'button',
      {
        class: 'paper-name',
        title: deps.folder.path,
        'aria-haspopup': 'menu',
        onclick: () => {
          const box = name.getBoundingClientRect();
          deps.paperMenu(box.left, box.bottom + 4);
        },
      },
      this.title,
      icon('chevronDown'),
    );
    this.sections = h('div', { class: 'paper-sections' });
    this.sections.addEventListener('keydown', (event) => this.onKey(event));
    this.element = h(
      'div',
      { class: 'paper-panel' },
      name,
      h(
        'button',
        { class: 'row go-to-file', title: 'Find any file of the folder', onclick: deps.goToFile },
        icon('search'),
        h('span', { class: 'row-label' }, 'Go to file'),
        h('kbd', {}, deps.shortcut('cmdorctrl+p')),
      ),
      this.sections,
    );
    this.render();
  }

  /** The document whose contents are listed. */
  get current(): PaperDocumentDto | undefined {
    return (
      this.paper?.documents.find((document) => document.path === this.document) ??
      this.paper?.documents[0]
    );
  }

  show(paper: PaperDto): void {
    this.paper = paper;
    this.render();
  }

  focus(): void {
    this.sections.querySelector<HTMLElement>('.row.active, .row')?.focus();
  }

  /** Files changed in these folders: their pictures are drawn again at the next listing. */
  forgetPictures(dirs: readonly string[]): void {
    for (const image of [...this.thumbnails.keys()]) {
      const folder = image.split('/').slice(0, -1).join('/');
      if (dirs.includes(URI.from(this.deps.uriOf(folder)).fsPath)) this.thumbnails.delete(image);
    }
  }

  /** The file shown in the middle (its document's contents are listed), and where in it. */
  setActive(relPath: string | undefined, from?: number): void {
    if (relPath === undefined) return;
    this.markPlace(true);
    if (this.active?.file === relPath && (from === undefined || from === this.active.from)) return;
    this.active = { file: relPath, from };
    const owner = this.paper?.documents.find((document) => document.files.includes(relPath));
    if (owner && owner.path !== this.current?.path) {
      this.document = owner.path;
      this.render();
    } else this.markActive();
  }

  /** Whether the middle shows the paper, so whether its row is marked. */
  markPlace(marked: boolean): void {
    if (marked === this.placeMarked) return;
    this.placeMarked = marked;
    this.markActive();
  }

  setUnsaved(relPaths: readonly string[]): void {
    this.unsaved = new Set(relPaths);
    for (const row of this.sections.querySelectorAll<HTMLElement>('.row[data-file]'))
      row.classList.toggle('unsaved', this.unsaved.has(row.dataset.file!));
  }

  // -------------------------------------------------------------------------------------------
  // Drawing

  private render(): void {
    const { paper } = this;
    const document = this.current;
    const main = paper?.documents[0];
    this.title.textContent = main?.title ?? this.deps.folder.name;
    if (!paper) {
      this.sections.replaceChildren(h('p', { class: 'note' }, 'Reading the paper…'));
      return;
    }
    const scroll = this.sections.scrollTop;
    this.sections.replaceChildren(
      ...(paper.documents.length > 1 ? [this.documents(paper.documents)] : []),
      ...(document
        ? [
            this.contents(document),
            ...(document.figures.length > 0 ? [this.figures(document)] : []),
            ...(document.bibliographies.length > 0 ? [this.references(document)] : []),
            ...(paper.setUp ? [this.versions(document)] : []),
          ]
        : [this.texFiles(paper.texFiles)]),
      ...(paper.notes.length > 0 ? [this.notes(paper.notes)] : []),
    );
    this.sections.scrollTop = scroll;
    this.markActive();
    this.setUnsaved([...this.unsaved]);
  }

  private section(
    id: string,
    label: string,
    rows: (HTMLElement | null)[],
    action?: HTMLElement,
  ): HTMLElement {
    const folded = this.folded.has(id);
    const list = h('div', { class: folded ? 'rows hidden' : 'rows' }, rows);
    const toggle = h(
      'button',
      {
        class: 'section-toggle',
        'aria-expanded': String(!folded),
        onclick: () => {
          const fold = !this.folded.has(id);
          if (fold) this.folded.add(id);
          else this.folded.delete(id);
          list.classList.toggle('hidden', fold);
          toggle.setAttribute('aria-expanded', String(!fold));
          writeList(FOLDED_KEY, [...this.folded]);
        },
      },
      label,
      icon('chevronRight', 14),
    );
    return h(
      'section',
      { class: 'paper-section', dataset: { section: id } },
      h('div', { class: 'section-head' }, toggle, action ?? null),
      list,
    );
  }

  private row(options: {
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
  }): HTMLButtonElement {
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
        void native.popupMenu(options.menu!(), event.clientX, event.clientY).then((id) => {
          if (id) options.choose?.(id);
        });
      });
    }
    return row;
  }

  private documents(documents: PaperDocumentDto[]): HTMLElement {
    const listed = documents.filter(
      (document) => document.role !== 'other' || document.path === this.current?.path,
    );
    const others = documents.filter((document) => !listed.includes(document));
    const all = this.unfoldedLists.has('documents') || listed.length === 0;
    return this.section('documents', 'Documents', [
      ...(all ? documents : listed).map((document) =>
        this.row({
          label: baseName(document.path).replace(/\.tex$/i, ''),
          title: document.title ? `${document.title}\n${document.path}` : document.path,
          class: document.path === this.current?.path ? 'chosen' : '',
          detail: { main: 'Main', supplement: 'Supplement', other: '' }[document.role],
          onclick: () => {
            this.document = document.path;
            this.render();
            const first = firstPlace(document);
            this.deps.showPlace(first.file, first.from, first.to);
          },
          ...this.fileMenu(document.path),
        }),
      ),
      all || others.length === 0
        ? null
        : this.more('documents', count(others.length, 'other document')),
    ]);
  }

  private contents(document: PaperDocumentDto): HTMLElement {
    return this.section(
      'contents',
      'Contents',
      document.contents.map((place) => this.place(place)),
    );
  }

  private place(place: PaperPlaceDto): HTMLElement {
    const label = place.kind === 'front' ? 'Front matter' : place.title || 'Untitled section';
    const waiting = [
      place.suggestions > 0 ? `${count(place.suggestions, 'suggestion')} to decide` : '',
      place.comments > 0 ? count(place.comments, 'open comment') : '',
    ].filter(Boolean);
    return this.row({
      label,
      title: [label, ...waiting, place.file].join('\n'),
      file: place.file,
      from: place.from,
      level: place.level,
      class: place.suggestions > 0 ? 'changed' : '',
      detail: place.comments > 0 ? String(place.comments) : undefined,
      onclick: () => {
        this.active = { file: place.file, from: place.from };
        this.markActive();
        this.deps.showPlace(place.file, place.from, place.to);
      },
      ...this.fileMenu(place.file, place),
    });
  }

  private figures(document: PaperDocumentDto): HTMLElement {
    const { figures } = document;
    const all = this.unfoldedLists.has('figures') || figures.length <= FIGURES_LISTED + 1;
    const listed = all ? figures : figures.slice(0, FIGURES_LISTED);
    return this.section('figures', 'Figures', [
      ...listed.map((figure) =>
        this.row({
          label: figure.name,
          title: figure.image ?? `${figure.name} is not in the folder`,
          class: figure.image ? 'figure' : 'figure missing',
          leading: this.thumbnail(figure),
          onclick: () => this.deps.showPlace(figure.file, figure.from, figure.to),
          ...(figure.image ? this.revealMenu(figure.image) : {}),
        }),
      ),
      all ? null : this.more('figures', `${figures.length - listed.length} more`),
    ]);
  }

  private thumbnail(figure: PaperFigureDto): HTMLElement {
    const frame = h('span', { class: 'thumbnail' }, icon('image', 14));
    const { image } = figure;
    if (!image) return frame;
    let loading = this.thumbnails.get(image);
    if (!loading) {
      loading = native.thumbnail(image).catch(() => undefined);
      this.thumbnails.set(image, loading);
    }
    void loading.then((url) => {
      if (url) frame.replaceChildren(h('img', { src: url, alt: '' }));
    });
    return frame;
  }

  private references(document: PaperDocumentDto): HTMLElement {
    return this.section(
      'references',
      'References',
      document.bibliographies.map((bibliography) =>
        this.row({
          label: baseName(bibliography.path),
          title: `${bibliography.path}\n${count(bibliography.entries, 'entry', 'entries')}`,
          file: bibliography.path,
          detail: String(bibliography.entries),
          onclick: () => this.deps.openFile(bibliography.path),
          ...this.revealMenu(bibliography.path),
        }),
      ),
    );
  }

  /** Markdown files: edited as they are, in the middle or in an app of the person's choice. */
  private notes(files: string[]): HTMLElement {
    const all = this.unfoldedLists.has('notes') || files.length <= NOTES_LISTED + 1;
    const listed = all ? files : files.slice(0, NOTES_LISTED);
    return this.section('notes', 'Notes', [
      ...listed.map((file) =>
        this.row({
          label: baseName(file),
          title: file,
          file,
          onclick: () => this.deps.openFile(file),
          ...this.revealMenu(file),
        }),
      ),
      all ? null : this.more('notes', `${files.length - listed.length} more`),
    ]);
  }

  private versions(document: PaperDocumentDto): HTMLElement {
    return this.section(
      'versions',
      'Compare with',
      [
        ...document.versions
          .slice(0, VERSIONS_LISTED)
          .map((version) => this.version(document, version)),
        this.row({
          label: document.versions.length > 0 ? 'Another version…' : 'An earlier version…',
          title: 'Choose a checkpoint, a day or a saved PDF to compare the paper with',
          class: 'quiet',
          onclick: () => this.deps.compareWith(document.path),
        }),
      ],
      iconButton(
        'plus',
        'Save a checkpoint of the paper as it is now',
        this.deps.saveVersion,
        'small',
      ),
    );
  }

  private version(document: PaperDocumentDto, version: PaperVersionDto): HTMLElement {
    const day = dayLabel(new Date(version.savedAt));
    return this.row({
      label: version.kind === 'checkpoint' ? version.name : day,
      title: `Mark what changed since ${version.kind === 'checkpoint' ? `“${version.name}”` : day}`,
      detail: version.kind === 'checkpoint' ? day : undefined,
      onclick: () => this.deps.compareWith(document.path, version.against),
    });
  }

  /** A folder without a document: its .tex files. */
  private texFiles(files: string[]): HTMLElement {
    if (files.length === 0) {
      return h(
        'p',
        { class: 'note' },
        'No LaTeX here yet. A paper is a .tex file with a \\documentclass line.',
      );
    }
    return this.section(
      'files',
      'LaTeX files',
      files.map((file) =>
        this.row({
          label: file,
          file,
          onclick: () => this.deps.openFile(file),
          ...this.revealMenu(file),
        }),
      ),
    );
  }

  private more(list: string, label: string): HTMLElement {
    return this.row({
      label: `Show ${label}`,
      class: 'quiet',
      onclick: () => {
        this.unfoldedLists.add(list);
        this.render();
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Menus, keyboard, the active row

  private fileMenu(relPath: string, place?: PaperPlaceDto) {
    const reveal = this.revealMenu(relPath);
    const views: [string, PaperView][] = [
      ['Show in Document', 'document'],
      ['Show in PDF', 'pdf'],
      ['Show in Source', 'source'],
    ];
    return {
      menu: (): MenuItemDto[] => [
        ...views.map(([label, id]) => ({ id, label })),
        { type: 'separator' },
        ...reveal.menu(),
      ],
      choose: (id: string) => {
        const view = views.find(([, known]) => known === id)?.[1];
        if (view) this.deps.showPlace(relPath, place?.from, place?.to, view);
        else reveal.choose(id);
      },
    };
  }

  private revealMenu(relPath: string) {
    return {
      menu: (): MenuItemDto[] => [
        {
          id: 'reveal',
          label: navigator.userAgent.includes('Windows')
            ? 'Show in File Explorer'
            : 'Show in Finder',
        },
        { id: 'copyPath', label: 'Copy Path' },
      ],
      choose: (id: string) => {
        if (id === 'reveal') this.deps.revealInOs(relPath);
        else if (id === 'copyPath')
          void navigator.clipboard.writeText(URI.from(this.deps.uriOf(relPath)).fsPath);
      },
    };
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = [...this.sections.querySelectorAll<HTMLElement>('.row, .section-toggle')].filter(
      (row) => row.offsetParent !== null,
    );
    const index = rows.indexOf(document.activeElement as HTMLElement);
    rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    event.preventDefault();
  }

  /** The contents row of the file shown: the place last gone to, else the file's first. */
  private markActive(): void {
    const { active } = this;
    const rows = [...this.sections.querySelectorAll<HTMLElement>('.row[data-file]')];
    const inFile =
      active && this.placeMarked ? rows.filter((row) => row.dataset.file === active.file) : [];
    const at = active?.from ?? 0;
    const row =
      [...inFile].reverse().find((candidate) => Number(candidate.dataset.from ?? 0) <= at) ??
      inFile[0];
    for (const other of rows) other.classList.toggle('active', other === row);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
}

/** Where a document opens: its first place with a heading (a main file is often only \inputs). */
export function firstPlace(document: PaperDocumentDto): {
  file: string;
  from?: number;
  to?: number;
} {
  const front = document.contents[0];
  const heading = document.contents.find((place) => place.kind !== 'front');
  if (!heading || heading.file === document.path || front?.file !== document.path)
    return { file: document.path };
  return { file: heading.file };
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
