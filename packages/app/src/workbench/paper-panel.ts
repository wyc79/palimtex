/**
 * The left side: its title (a menu of other papers) with whether all of the paper is saved
 * (KF D199), Go to File, and the paper or its folder (files-panel.ts). The paper, shown first: its
 * documents when it has several, then the document's contents with a change bar beside each section
 * that has suggestions and the number of comments, its figures, its references, the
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
  PaperSpanDto,
  PaperVersionDto,
  ProjectFilesDto,
  TextEditDto,
  UriDto,
} from '../shared/protocol.js';
import { PageFind } from '../shared/find-in-page.js';
import { movePlace, offsetAfter } from '../shared/text-edits.js';
import { native } from './bridge.js';
import { h, icon, iconButton } from './dom.js';
import { baseName, count, dayLabel } from './labels.js';
import { FilesPanel, panelRow, type RowOptions } from './files-panel.js';
import type { FindIn } from './find.js';
import { PictureCache } from './pictures.js';
import { SavedMark } from './saved-mark.js';
import { readList, writeList } from './stored.js';
import type { SavedState } from './views.js';

export function fileUri(path: string): UriDto {
  const uri = URI.file(path);
  return { scheme: uri.scheme, authority: uri.authority, path: uri.path, query: '', fragment: '' };
}

/** The path of a file as the system writes it. */
export function fsPath(uri: UriDto): string {
  return URI.from(uri).fsPath;
}

export interface PaperPanelDeps {
  folder: { name: string; path: string };
  /** A path of the paper's folder as the system writes it. */
  fsPathOf(relPath: string): string;
  /** Show a file of the paper, or a place in it, in the view the person is in or the one given. */
  showPlace(relPath: string, place?: PaperSpanDto, view?: PaperView): void;
  openFile(relPath: string): void;
  compareWith(document: string, against?: string): void;
  /** Read a text kept of one file, by the version that keeps it. */
  openKeptText(document: string, against: string): void;
  saveVersion(): void;
  revealInOs(relPath: string): void;
  goToFile(): void;
  files(): Promise<ProjectFilesDto>;
  /** Ask for a name and make a note, in a folder of the paper or where its notes go. */
  newNote(folder?: string): void;
  /** Ask for a name and make an empty file, in a folder of the opened one (KF D83). */
  newFile(folder?: string): void;
  /** Ask for Markdown files and copy them in. */
  addNotes(): void;
  paperMenu(x: number, y: number): void;
  /** A key's label on this platform. */
  shortcut(key: string): string;
}

/** The two ways the left side lists a paper (KF D76). */
const SIDES = [
  { id: 'paper', label: 'Paper', title: 'The paper: its contents, figures, references and notes' },
  { id: 'files', label: 'Files', title: 'The folder: every file in it' },
] as const;
type Side = (typeof SIDES)[number]['id'];
const SIDE_KEY = 'palimtex.leftSide';

/** The sections a person folded, kept for every paper. */
const FOLDED_KEY = 'palimtex.foldedSections';
/** Rows shown before "Show all" in the sections that can be long. */
const FIGURES_LISTED = 6;
const VERSIONS_LISTED = 4;
/** Of them, texts kept when another program changed a file too, so there is room for the rest. */
const KEPT_TEXTS_LISTED = 2;
const NOTES_LISTED = 5;

const isKept = ({ isKeptText, isKeptFile }: PaperVersionDto) => isKeptText || isKeptFile;

/** The versions listed at once, newest first; all of them are behind "Another version…". */
export function listedVersions(versions: readonly PaperVersionDto[]): PaperVersionDto[] {
  let kept = 0;
  return versions
    .filter((version) => !isKept(version) || ++kept <= KEPT_TEXTS_LISTED)
    .slice(0, VERSIONS_LISTED);
}

export class PaperPanel {
  readonly element: HTMLDivElement;
  /** Both lists, one shown: the find box goes over them. */
  readonly lists: HTMLDivElement;
  private readonly title: HTMLSpanElement;
  private readonly mark: SavedMark;
  private readonly sections: HTMLDivElement;
  private readonly files: FilesPanel;
  private readonly newFile: HTMLButtonElement;
  private readonly sideButtons = new Map<Side, HTMLButtonElement>();
  private side: Side = readList(SIDE_KEY)[0] === 'files' ? 'files' : 'paper';
  private paper: PaperDto | undefined;
  private document: string | undefined;
  private active: { file: string; from?: number; visit?: symbol } | undefined;
  private placeMarked = true;
  /** The section the person is in (`sectionKey`). */
  private currentSection: string | undefined;
  /** The section the list was last scrolled to; it is scrolled only for another one (KF D125). */
  private shownSection: string | undefined;
  private unsaved = new Set<string>();
  private readonly folded: Set<string>;
  private readonly unfoldedLists = new Set<string>();
  /** Whether a text has what ⌘F looks for, while it does. */
  private isFound: (text: string) => boolean = () => false;
  private readonly thumbnails: PictureCache;

  constructor(private readonly deps: PaperPanelDeps) {
    this.folded = new Set(readList(FOLDED_KEY));
    this.thumbnails = new PictureCache(native.thumbnail, deps.fsPathOf);
    this.title = h('span', { class: 'paper-title' }, deps.folder.name);
    this.mark = new SavedMark(
      `This paper has unsaved changes: ${deps.shortcut('cmdorctrl+s')} saves them`,
    );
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
      this.mark.element,
      icon('chevronDown'),
    );
    this.sections = h('div', { class: 'paper-sections', tabIndex: -1 });
    this.files = new FilesPanel({
      folder: deps.folder,
      popupMenu: native.popupMenu,
      files: () => deps.files(),
      openFile: (relPath) => deps.openFile(relPath),
      newNote: (folder) => deps.newNote(folder),
      newFile: (folder) => deps.newFile(folder),
      fileMenu: (relPath) =>
        /\.tex$/i.test(relPath) ? this.fileMenu(relPath) : this.revealMenu(relPath),
    });
    this.lists = h('div', { class: 'paper-lists' }, this.sections, this.files.element);
    this.lists.addEventListener('keydown', (event) => this.onKey(event));
    const sides = h('div', { class: 'view-switch', role: 'group', 'aria-label': 'Left side' });
    for (const { id, label, title } of SIDES) {
      const button = h(
        'button',
        { class: 'view-option', title, onclick: () => this.show(id) },
        label,
      );
      this.sideButtons.set(id, button);
      sides.append(button);
    }
    this.newFile = h(
      'button',
      {
        class: 'row go-to-file',
        title: 'Make an empty file of any kind in this folder',
        onclick: () => deps.newFile(),
      },
      icon('plus'),
      h('span', { class: 'row-label' }, 'New file'),
    );
    this.element = h(
      'div',
      { class: 'paper-panel' },
      name,
      this.mark.said,
      sides,
      h(
        'button',
        { class: 'row go-to-file', title: 'Find any file of the folder', onclick: deps.goToFile },
        icon('search'),
        h('span', { class: 'row-label' }, 'Go to file'),
        h('kbd', {}, deps.shortcut('cmdorctrl+p')),
      ),
      this.newFile,
      this.lists,
    );
    this.render();
    this.show(this.side);
  }

  /** The paper's own list, or the folder's files. */
  show(side: Side): void {
    this.side = side;
    for (const [id, button] of this.sideButtons)
      button.setAttribute('aria-pressed', String(id === side));
    this.sections.classList.toggle('hidden', side !== 'paper');
    this.files.element.classList.toggle('hidden', side !== 'files');
    this.newFile.classList.toggle('hidden', side !== 'files');
    writeList(SIDE_KEY, [side]);
    this.reveal();
    if (side === 'files') void this.files.refresh();
  }

  /** The list is in sight again: where the person went meanwhile is brought into sight. */
  reveal(): void {
    this.files.reveal();
    this.revealSection();
  }

  private get list(): HTMLElement {
    return this.side === 'files' ? this.files.element : this.sections;
  }

  /** The document whose contents are listed. */
  get current(): PaperDocumentDto | undefined {
    return (
      this.paper?.documents.find((document) => document.path === this.document) ??
      this.paper?.documents[0]
    );
  }

  setPaper(paper: PaperDto): void {
    this.paper = paper;
    this.render();
    if (this.side === 'files') void this.files.refresh();
  }

  focus(): void {
    this.list.querySelector<HTMLElement>('.row.active, .row')?.focus();
  }

  /** How ⌘F looks through the list shown: row after row, as it stands. */
  readonly findIn: FindIn = (tell) =>
    new PageFind(
      window,
      {
        page: this.lists,
        skip: '.section-head',
        unfold: (has, at) => this.look(has, at),
      },
      tell,
    );

  /**
   * What is folded or behind "Show more" is listed while it is found; then as before, but the row
   * shown last (`at`) stays in sight.
   */
  private look(has: ((text: string) => boolean) | undefined, at?: Element): void {
    this.isFound = has ?? (() => false);
    const row = at?.closest('.row')?.getAttribute('title');
    const section = at?.closest<HTMLElement>('.paper-section')?.dataset.section;
    this.render();
    if (row && section && !this.isListed(section, row)) {
      if (this.folded.delete(section)) writeList(FOLDED_KEY, [...this.folded]);
      this.unfoldedLists.add(section);
      this.render();
    }
    this.files.look(this.isFound, at);
  }

  private isListed(section: string, title: string): boolean {
    const rows = this.sections.querySelectorAll<HTMLElement>(`[data-section="${section}"] .row`);
    return [...rows].some((row) => row.title === title && row.offsetParent !== null);
  }

  /** Files changed in these folders: their pictures are drawn again at the next listing. */
  forgetPictures(dirs: readonly string[]): void {
    this.thumbnails.forget(dirs);
  }

  /**
   * The file shown in the middle (its document's contents are listed), and where in it. `visit` is
   * the same one while the person only types there, which goes to no other section.
   */
  setActive(relPath: string | undefined, from?: number, visit?: symbol): void {
    if (relPath === undefined) return;
    this.files.setActive(relPath);
    this.markPlace(true);
    const { active } = this;
    const typed = visit !== undefined && visit === active?.visit;
    if (active?.file === relPath && (from === undefined || from === active.from || typed)) {
      this.active = { file: relPath, from: from ?? active.from, visit };
      return;
    }
    this.active = { file: relPath, from, visit };
    const owner = this.paper?.documents.find((document) => document.files.includes(relPath));
    if (owner && owner.path !== this.current?.path) {
      this.document = owner.path;
      this.currentSection = undefined;
      this.shownSection = undefined;
      this.render();
    } else this.markActive();
  }

  /**
   * A file just made is where the person is (KF D134): its row is brought into sight, a note's
   * though Notes was folded.
   */
  showMade(relPath: string): void {
    if (this.paper?.notes.includes(relPath) && this.folded.delete('notes')) {
      writeList(FOLDED_KEY, [...this.folded]);
      this.render();
    }
    this.shownSection = undefined;
    this.markActive();
  }

  /**
   * A file was changed: its places move along until the paper is read again. `isSaved`: its text is
   * the saved one again.
   */
  edited(relPath: string, updates: readonly TextEditDto[][], isSaved: boolean): void {
    for (const { contents, figures } of this.paper?.documents ?? []) {
      for (const place of [...contents, ...figures]) {
        if (place.file !== relPath) continue;
        const { saved } = place;
        movePlace(place, updates);
        // Undone or given up: they are back where the saved file has them.
        if (isSaved && saved) Object.assign(place, saved);
      }
    }
    for (const { dataset } of this.sections.querySelectorAll<HTMLElement>('.row[data-from]'))
      if (dataset.file === relPath)
        dataset.from = String(offsetAfter(Number(dataset.from), updates));
    if (this.active?.file === relPath && this.active.from !== undefined)
      this.active.from = offsetAfter(this.active.from, updates);
  }

  /** A file is saved as it is now: its places are where it has them. */
  saved(relPath: string): void {
    for (const { contents, figures } of this.paper?.documents ?? [])
      for (const place of [...contents, ...figures]) if (place.file === relPath) delete place.saved;
  }

  /** Whether the middle shows the paper, so whether its row is marked. */
  markPlace(marked: boolean): void {
    if (marked === this.placeMarked) return;
    this.placeMarked = marked;
    this.markActive(true);
  }

  /** The sign beside the title. `isSaving`: a save takes long. */
  showSaved(state: SavedState | undefined, isSaving: boolean): void {
    this.mark.show(state, isSaving);
  }

  /** ⌘S is done: the check answers it, where it is here. */
  savedAsAsked(): void {
    this.mark.answer();
  }

  setUnsaved(relPaths: readonly string[]): void {
    this.unsaved = new Set(relPaths);
    this.files.setUnsaved(this.unsaved);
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
      this.notes(paper.notes),
    );
    this.sections.scrollTop = scroll;
    this.markActive(true);
    this.setUnsaved([...this.unsaved]);
  }

  private section(
    id: string,
    label: string,
    rows: (HTMLElement | null)[],
    action?: HTMLElement,
  ): HTMLElement {
    const isFound = rows.some((row) => row && this.isFound(row.textContent ?? ''));
    const folded = this.folded.has(id) && !isFound;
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
          this.revealSection();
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

  private row(options: RowOptions): HTMLButtonElement {
    return panelRow(options, native.popupMenu);
  }

  private documents(documents: PaperDocumentDto[]): HTMLElement {
    const listed = documents.filter(
      (document) => document.role !== 'other' || document.path === this.current?.path,
    );
    const others = documents.filter((document) => !listed.includes(document));
    const all =
      this.unfoldedLists.has('documents') ||
      listed.length === 0 ||
      others.some(({ path }) => this.isFound(documentLabel(path)));
    return this.section('documents', 'Documents', [
      ...(all ? documents : listed).map((document) =>
        this.row({
          label: documentLabel(document.path),
          title: document.title ? `${document.title}\n${document.path}` : document.path,
          class: document.path === this.current?.path ? 'chosen' : '',
          detail: { main: 'Main', supplement: 'Supplement', other: '' }[document.role],
          onclick: () => {
            this.document = document.path;
            this.render();
            this.deps.showPlace(firstPlace(document));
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
        this.deps.showPlace(place.file, place);
      },
      ...this.fileMenu(place.file, place),
    });
  }

  private figures(document: PaperDocumentDto): HTMLElement {
    const { figures } = document;
    const all =
      this.unfoldedLists.has('figures') ||
      figures.length <= FIGURES_LISTED + 1 ||
      figures.slice(FIGURES_LISTED).some(({ name }) => this.isFound(name));
    const listed = all ? figures : figures.slice(0, FIGURES_LISTED);
    return this.section('figures', 'Figures', [
      ...listed.map((figure) =>
        this.row({
          label: figure.name,
          title: figure.image ?? `${figure.name} is not in the folder`,
          class: figure.image ? 'figure' : 'figure missing',
          leading: this.thumbnail(figure),
          onclick: () => this.deps.showPlace(figure.file, figure),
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
    void this.thumbnails.get(image).then((url) => {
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

  /** Markdown files: written in the middle or in an app of the person's choice. */
  private notes(files: string[]): HTMLElement {
    const add = iconButton('plus', 'Add a note', () => void this.addNote(add), 'small');
    add.setAttribute('aria-haspopup', 'menu');
    const all =
      this.unfoldedLists.has('notes') ||
      files.length <= NOTES_LISTED + 1 ||
      files.slice(NOTES_LISTED).some((file) => this.isFound(baseName(file)));
    const listed = all ? files : files.slice(0, NOTES_LISTED);
    return this.section(
      'notes',
      'Notes',
      [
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
        files.length > 0
          ? null
          : this.row({
              label: 'New note…',
              title: 'Write a Markdown note beside the paper',
              class: 'quiet',
              onclick: () => this.deps.newNote(),
            }),
      ],
      add,
    );
  }

  private async addNote(button: HTMLElement): Promise<void> {
    const box = button.getBoundingClientRect();
    const chosen = await native.popupMenu(
      [
        { id: 'new', label: 'New Note…' },
        { id: 'add', label: 'Add Markdown Files…' },
      ],
      box.left,
      box.bottom + 4,
    );
    if (chosen === 'new') this.deps.newNote();
    else if (chosen === 'add') this.deps.addNotes();
  }

  private versions(document: PaperDocumentDto): HTMLElement {
    return this.section(
      'versions',
      'Compare with',
      [
        ...listedVersions(document.versions).map((version) => this.version(document, version)),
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
    if (isKept(version)) {
      return this.row({
        // Its file, whose text it is and when: all of it is read, on more lines than one.
        label: version.keptBy ? `${version.name} · ${version.keptBy}` : version.name,
        // Its name too: ⌘F tells a row by its title.
        title: version.isKeptFile
          ? `Look at “${version.name}”, or put it back`
          : `Read “${version.name}”, see what differs from the file as it is now, or put it back`,
        class: 'kept-text',
        onclick: () =>
          version.isKeptFile
            ? this.deps.compareWith(document.path, version.against)
            : this.deps.openKeptText(document.path, version.against),
      });
    }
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
        if (view) this.deps.showPlace(relPath, place, view);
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
        else if (id === 'copyPath') void navigator.clipboard.writeText(this.deps.fsPathOf(relPath));
      },
    };
  }

  private onKey(event: KeyboardEvent): void {
    if (this.side === 'files') this.files.onKey(event);
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    // Clicked beside its rows, the list is scrolled.
    if (event.target === this.list) return;
    const rows = [...this.list.querySelectorAll<HTMLElement>('.row, .section-toggle')].filter(
      (row) => row.offsetParent !== null,
    );
    const index = rows.indexOf(document.activeElement as HTMLElement);
    rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    event.preventDefault();
  }

  /**
   * Marks the contents row of the file shown (the place last gone to, else the file's first) and
   * brings it into sight when it is another section than before. While the middle shows Settings
   * nothing is marked, but a section chosen then is where the person is. `stayed`: they went
   * nowhere (the list was drawn again), so a section with another name or place is not another one.
   */
  private markActive(stayed = false): void {
    const { active } = this;
    const rows = [...this.sections.querySelectorAll<HTMLElement>('.row[data-file]')];
    const inFile = active ? rows.filter((row) => row.dataset.file === active.file) : [];
    const at = active?.from ?? 0;
    // Without a cursor to go by, a file changed on disk may have the section elsewhere.
    const same = (candidate: HTMLElement) => sectionKey(candidate, inFile) === this.currentSection;
    const row =
      (stayed && !active?.visit ? inFile.find(same) : undefined) ??
      [...inFile].reverse().find((candidate) => Number(candidate.dataset.from ?? 0) <= at) ??
      inFile[0];
    for (const other of rows) other.classList.toggle('active', this.placeMarked && other === row);
    if (!row) return;
    const section = sectionKey(row, inFile);
    if (stayed && this.shownSection !== undefined && this.shownSection === this.currentSection)
      this.shownSection = section;
    this.currentSection = section;
    this.revealSection();
  }

  /** Bring the section the person is in into sight, once, as soon as the list is. */
  private revealSection(): void {
    if (this.currentSection === this.shownSection) return;
    const row = this.sections.querySelector<HTMLElement>('.row.active');
    if (!row?.offsetParent) return;
    this.shownSection = this.currentSection;
    row.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * A section that stays the same while text is added above it: its file, its name, and which of
 * that name it is.
 */
function sectionKey(row: HTMLElement, inFile: readonly HTMLElement[]): string {
  const name = (other: HTMLElement) => other.querySelector('.row-label')?.textContent ?? '';
  const namesakes = inFile.filter((other) => name(other) === name(row));
  return JSON.stringify([row.dataset.file, name(row), namesakes.indexOf(row)]);
}

const documentLabel = (path: string) => baseName(path).replace(/\.tex$/i, '');

/** The file a document opens on: its first with a heading (a main file is often only \inputs). */
export function firstPlace(document: PaperDocumentDto): string {
  const front = document.contents[0];
  const heading = document.contents.find((place) => place.kind !== 'front');
  if (!heading || heading.file === document.path || front?.file !== document.path)
    return document.path;
  return heading.file;
}
