/**
 * A Markdown note shown formatted and written in place (KF D75), as CodeMirror extensions over
 * the note's own text: marks are hidden until the cursor is in them, pictures and tables are
 * drawn until they are clicked, to-do boxes tick. What is typed, saved and sent to the host is
 * the file's text, character for character. Where everything is comes from
 * markdown-structure.ts, the keys from markdown-keys.ts.
 */
import { searchPanelOpen } from '@codemirror/search';
import {
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from '@codemirror/view';
import { h, icon } from './dom.js';
import {
  continueList,
  indentLess,
  indentMore,
  insertLink,
  removeMark,
  toggleEm,
  toggleStrong,
} from './markdown-keys.js';
import { cellText, parseInline, renderInline } from './markdown.js';
import {
  headingSlug,
  linkTarget,
  markdownStructure,
  type Bullet,
  type MarkdownStructure,
  type Picture,
  type Span,
  type Style,
  type Styled,
  type Table,
} from './markdown-structure.js';

export interface MarkdownDeps {
  /** The note, as a path in the paper's folder. */
  note: string;
  /** A picture of the folder as a data URL; undefined when it cannot be shown. */
  picture(relPath: string): Promise<string | undefined>;
  openFile(relPath: string): void;
  openWeb(url: string): void;
}

/** Notes longer than this are shown as plain text: every key would redraw all of it. */
const LONGEST = 400_000;

const focusChanged = StateEffect.define<boolean>();
/** Pictures of the folder changed: read them again. */
export const picturesChanged = StateEffect.define<null>();

interface Formatted {
  structure: MarkdownStructure;
  /** The editor has the keyboard. */
  focused: boolean;
  /** The person has been in the text: until then nothing is unfolded, so a note opens clean. */
  touched: boolean;
  /** Goes up when the pictures are to be read again. */
  pictures: number;
  decorations: DecorationSet;
}

export function formattedMarkdown(deps: MarkdownDeps): Extension {
  const draw = (state: EditorState, look: Omit<Formatted, 'decorations'>): Formatted => ({
    ...look,
    decorations: decorate(state, look, deps),
  });
  const formatted = StateField.define<Formatted>({
    create: (state) =>
      draw(state, {
        structure: structureOf(state),
        focused: false,
        touched: false,
        pictures: 0,
      }),
    update(value, tr) {
      let { focused, touched, pictures } = value;
      for (const effect of tr.effects) {
        if (effect.is(focusChanged)) focused = effect.value;
        if (effect.is(picturesChanged)) pictures++;
      }
      if (tr.isUserEvent('select') || tr.isUserEvent('input') || tr.isUserEvent('delete'))
        touched = true;
      const same =
        focused === value.focused && touched === value.touched && pictures === value.pictures;
      const searching = searchPanelOpen(tr.state) !== searchPanelOpen(tr.startState);
      if (!tr.docChanged && !tr.selection && same && !searching) return value;
      const structure = tr.docChanged ? structureOf(tr.state) : value.structure;
      return draw(tr.state, { structure, focused, touched, pictures });
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
  const structure = (view: EditorView) => view.state.field(formatted).structure;

  return [
    formatted,
    EditorView.focusChangeEffect.of((_state, focused) => focusChanged.of(focused)),
    EditorView.editorAttributes.of({ class: 'formatted' }),
    EditorView.contentAttributes.of({ 'aria-label': 'Note' }),
    EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (event.button !== 0) return false;
        const target = event.target as HTMLElement;
        const box = target.closest<HTMLElement>('.md-task');
        if (box) {
          toggleTask(view, structure(view), view.posAtDOM(box));
          event.preventDefault();
          return true;
        }
        const cell = target.closest<HTMLElement>('.md-table [data-at]');
        if (cell && !target.closest('a')) {
          view.dispatch({
            selection: { anchor: Math.min(Number(cell.dataset.at), view.state.doc.length) },
            userEvent: 'select.pointer',
          });
          view.focus();
          event.preventDefault();
          return true;
        }
        if (!event.metaKey && !event.ctrlKey) return false;
        const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const link = at === null ? undefined : linkAt(structure(view), at);
        if (!link) return false;
        follow(view, structure(view), link.href!, deps);
        event.preventDefault();
        return true;
      },
    }),
    Prec.high(
      keymap.of([
        { key: 'ArrowDown', run: (view) => enterTable(view, structure(view), true) },
        { key: 'ArrowUp', run: (view) => enterTable(view, structure(view), false) },
        { key: 'Mod-b', run: toggleStrong },
        { key: 'Mod-i', run: toggleEm },
        { key: 'Mod-k', run: insertLink },
        { key: 'Enter', run: continueList },
        { key: 'Backspace', run: removeMark },
        { key: 'Tab', run: indentMore },
        { key: 'Shift-Tab', run: indentLess },
      ]),
    ),
  ];
}

const NOTHING = markdownStructure('');
const structureOf = (state: EditorState) =>
  state.doc.length > LONGEST ? NOTHING : markdownStructure(state.sliceDoc());

// ---------------------------------------------------------------------------------------------
// Drawing

const STYLES: Record<Style, string> = {
  strong: 'md-strong',
  em: 'md-em',
  strike: 'md-strike',
  code: 'md-code',
  link: 'md-link',
  math: 'md-math',
  number: 'md-number',
};
const HIDDEN = Decoration.replace({});

function decorate(
  state: EditorState,
  look: Omit<Formatted, 'decorations'>,
  deps: MarkdownDeps,
): DecorationSet {
  const { structure } = look;
  const live = look.touched && (look.focused || searchPanelOpen(state));
  const { ranges } = state.selection;
  /** The cursor or the selection touches it, so its Markdown shows. */
  const inside = (span: Span) =>
    live && ranges.some((range) => range.from <= span.to && range.to >= span.from);
  const out: Range<Decoration>[] = [];
  const line = (at: number, attributes: Record<string, string>) =>
    out.push(Decoration.line({ attributes }).range(state.doc.lineAt(at).from));

  for (const { at, kind, level } of structure.lines) {
    const heading = kind === 'heading' ? ` md-h${level}` : '';
    const depth = kind === 'quote' ? `--quote: ${level}` : `--item: ${level + 1}`;
    const indented = kind === 'quote' || kind.startsWith('item');
    line(at, { class: `md-${kind}${heading}`, ...(indented ? { style: depth } : {}) });
  }
  for (const block of structure.codeBlocks)
    if (block.language) line(block.from, { 'data-language': block.language });
  for (const { style, href, from, to } of structure.styled) {
    if (to <= from) continue;
    const attributes = href ? { title: `${href}\n${FOLLOW}` } : undefined;
    out.push(Decoration.mark({ class: STYLES[style], attributes }).range(from, to));
  }
  for (const mark of structure.marks)
    if (mark.to > mark.from && !inside(mark.within)) out.push(HIDDEN.range(mark.from, mark.to));
  for (const bullet of structure.bullets)
    if (!inside({ from: bullet.from, to: bullet.to - 1 }))
      out.push(
        Decoration.replace({ widget: new BulletWidget(bullet) }).range(bullet.from, bullet.to),
      );
  for (const rule of structure.rules)
    if (!inside(rule)) out.push(Decoration.line({ class: 'md-rule' }).range(rule.from));
  for (const rule of structure.rules)
    if (rule.to > rule.from && !inside(rule)) out.push(HIDDEN.range(rule.from, rule.to));
  for (const picture of structure.pictures) {
    const widget = new PictureWidget(picture, look.pictures, deps);
    if (!inside(picture)) out.push(Decoration.replace({ widget }).range(picture.from, picture.to));
    // While its Markdown is open the picture stays below it, so the page does not jump.
    else if (picture.alone)
      out.push(
        Decoration.widget({ widget, side: 1, block: true }).range(state.doc.lineAt(picture.to).to),
      );
  }
  for (const table of structure.tables) {
    if (!inside(table)) {
      const widget = new TableWidget(state.sliceDoc(table.from, table.to), table);
      out.push(Decoration.replace({ widget, block: true }).range(table.from, table.to));
      continue;
    }
    const last = state.doc.lineAt(table.to).number;
    for (let n = state.doc.lineAt(table.from).number; n <= last; n++)
      out.push(Decoration.line({ class: 'md-table-source' }).range(state.doc.line(n).from));
  }
  return Decoration.set(out, true);
}

const FOLLOW = navigator.userAgent.includes('Mac') ? '⌘-click to open' : 'Ctrl+click to open';

class BulletWidget extends WidgetType {
  constructor(private readonly bullet: Bullet) {
    super();
  }

  override eq(other: BulletWidget): boolean {
    return other.bullet.task?.done === this.bullet.task?.done;
  }

  toDOM(): HTMLElement {
    const { task } = this.bullet;
    if (!task) return h('span', { class: 'md-bullet' }, '•');
    return h(
      'span',
      { class: 'md-bullet' },
      h(
        'span',
        {
          class: 'md-task',
          role: 'checkbox',
          'aria-checked': String(task.done),
          title: task.done ? 'Mark as not done' : 'Mark as done',
        },
        task.done ? icon('check', 12) : null,
      ),
    );
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

class PictureWidget extends WidgetType {
  constructor(
    private readonly picture: Picture,
    private readonly version: number,
    private readonly deps: MarkdownDeps,
  ) {
    super();
  }

  override eq(other: PictureWidget): boolean {
    const [a, b] = [this.picture, other.picture];
    return (
      a.src === b.src && a.alt === b.alt && a.alone === b.alone && this.version === other.version
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const { src, alt, alone } = this.picture;
    const box = h('span', { class: alone ? 'md-picture' : 'md-picture inline' });
    const missing = (why: string) => {
      box.classList.add('missing');
      box.replaceChildren(icon('image', 14), h('span', {}, alt || src), h('small', {}, why));
      view.requestMeasure();
    };
    const target = linkTarget(this.deps.note, src);
    if (target?.kind === 'web') missing('On the web: not loaded here');
    else if (target?.kind !== 'file') missing('Not in this folder');
    else
      void this.deps.picture(target.path).then(
        (url) => {
          if (!url) return missing('Not in this folder');
          const image = h('img', { src: url, alt, title: alt || target.path });
          image.addEventListener('load', () => view.requestMeasure());
          box.replaceChildren(image);
        },
        () => missing('Could not be read'),
      );
    return box;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

class TableWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly table: Table,
  ) {
    super();
  }

  override eq(other: TableWidget): boolean {
    // Its cells know where they are, so the same table elsewhere is drawn again.
    return other.source === this.source && other.table.from === this.table.from;
  }

  override get estimatedHeight(): number {
    return this.table.rows.length * 34 + 16;
  }

  toDOM(): HTMLElement {
    const [header = []] = this.table.rows;
    return h(
      'div',
      { class: 'md-table prose-table' },
      h(
        'table',
        {},
        this.table.rows.map((row, index) =>
          h(
            'tr',
            {},
            header.map((_, column) => {
              const cell = row[column];
              const align = this.table.align[column];
              return h(
                index === 0 ? 'th' : 'td',
                {
                  dataset: { at: String(cell?.to ?? row.at(-1)?.to ?? this.table.from) },
                  ...(align ? { style: { textAlign: align } } : {}),
                },
                cell ? renderInline(parseInline(cellText(cell.text)), () => undefined) : null,
              );
            }),
          ),
        ),
      ),
    );
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Clicking

function toggleTask(view: EditorView, { bullets }: MarkdownStructure, at: number): void {
  const bullet = bullets.find(({ from, to }) => at >= from && at <= to);
  if (!bullet?.task) return;
  view.dispatch({
    changes: {
      from: bullet.task.at,
      to: bullet.task.at + 1,
      insert: bullet.task.done ? ' ' : 'x',
    },
    userEvent: 'input.task',
  });
}

/** Up and Down go into a table that is drawn, where the editor alone would pass over it. */
function enterTable(view: EditorView, { tables }: MarkdownStructure, down: boolean): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const { head } = view.moveVertically(main, down);
  const passed = tables.filter(({ from, to }) =>
    down ? from > main.head && to < head : to < main.head && from > head,
  );
  const table = down ? passed[0] : passed.at(-1);
  if (!table) return false;
  const anchor = down ? table.from : view.state.doc.lineAt(table.to).from;
  view.dispatch({ selection: { anchor }, userEvent: 'select', scrollIntoView: true });
  return true;
}

const linkAt = ({ styled }: MarkdownStructure, at: number): Styled | undefined =>
  styled.find(({ style, href, from, to }) => style === 'link' && href && at >= from && at <= to);

function follow(
  view: EditorView,
  structure: MarkdownStructure,
  href: string,
  deps: MarkdownDeps,
): void {
  const target = linkTarget(deps.note, href);
  if (target?.kind === 'web') deps.openWeb(target.url);
  else if (target?.kind === 'file') deps.openFile(target.path);
  else if (target?.kind === 'heading') {
    const heading = structure.lines.find(({ at, kind }) => {
      const title = view.state.doc.lineAt(at).text.replace(/^\s*#+\s*|\s#+\s*$/g, '');
      return kind === 'heading' && headingSlug(title) === target.heading.toLowerCase();
    });
    if (heading)
      view.dispatch({
        selection: { anchor: view.state.doc.lineAt(heading.at).to },
        effects: EditorView.scrollIntoView(heading.at, { y: 'start', yMargin: 24 }),
      });
  }
}
