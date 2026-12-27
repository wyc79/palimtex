/**
 * What the agent can do with the PDFs of the references the paper cites: see which have one, and
 * read or search one by page. Both only read, over `palimtex references`, which reads PDFs in its
 * own process; a comment that quotes one is add_comment's (./paper-tools.ts).
 */
import { type ReferenceFolder, listed, referencesAsLastSeen } from '@palimtex/core';
import type { ToolResult } from './engine.js';
import {
  clip,
  integer,
  object,
  requiredText,
  short,
  text,
  ToolProblem,
  whole,
  type PaperTool,
} from './tool-parts.js';

/** A cited paper's words in a comment, as the model gives them. */
export const CITES = {
  ...object(
    {
      reference: text('The citation key'),
      page: integer(
        'The page of its PDF the words are on, as read_reference counts them; the first of the two when they run on to the next page with only the page number between',
      ),
      words: text('One passage of that page, word for word, nothing left out'),
    },
    ['reference', 'page', 'words'],
  ),
  description:
    'When the comment is about what a cited paper says: that paper’s own words. They are checked against its PDF, the comment is refused when they are not there, and they are put at its end, so do not repeat them in comment.',
};

/** The same as options of `palimtex comments add`. */
export function citesOptions(cites: unknown): string[] {
  if (cites === undefined || cites === null) return [];
  const given = cites as Record<string, unknown>;
  return [
    `--cites=${requiredText(given, 'reference')}`,
    `--cited-page=${whole(given.page) ?? ''}`,
    `--cited-words=${requiredText(given, 'words')}`,
  ];
}

/** The references' PDFs by name, which the agent may name in what it writes. */
export const referencePdfs = (root: string): string[] =>
  (referencesAsLastSeen(root)?.references ?? []).flatMap(({ pdf, possible = [] }) =>
    [...(pdf ? [pdf] : []), ...possible].flatMap(({ path, name }) => [path, name]),
  );

interface BriefList {
  finished: boolean;
  read?: { pdfs: number; of: number };
  references: Record<string, string[]>;
  possible?: Record<string, string[]>;
  folders: ReferenceFolder[];
}

interface Pages {
  title: string;
  pageCount: number;
  pages: { page: number; text: string }[];
}

interface Matches {
  title: string;
  pageCount: number;
  matches: { page: number; text: string }[];
  more: boolean;
}

/** `ask` gives a command's data, or throws its refusal. */
export function createReferenceTools(
  ask: <T>(args: string[], signal: AbortSignal) => Promise<T>,
): PaperTool[] {
  return [
    {
      name: 'list_references',
      description:
        'Every reference in the paper’s .bib files by whether there is a PDF of it to read, all in one call: in the paper’s folder (bib_pdfs/), in a shared folder, not sure (the person has to say which PDF it is), no PDF found, or a PDF without readable text.',
      parameters: object({}),
      doing: () => 'Looking at the references’ PDFs',
      async run(_args, signal) {
        const list = await ask<BriefList>(['references', 'list', '--brief'], signal);
        const { finished, read, references, possible, folders } = list;
        const states = Object.entries(references).map(
          ([state, keys]) => `${state} (${keys.length}): ${keys.join(', ')}`,
        );
        return {
          text: clip(
            [
              ...(states.length > 0 ? states : ['The paper’s .bib files have no references.']),
              ...Object.entries(possible ?? {}).map(
                ([key, pdfs]) => `Not sure: ${key} may be ${listed(pdfs)}.`,
              ),
              ...folders.flatMap(({ path, problem }) => (problem ? [`${path}: ${problem}`] : [])),
              ...(finished
                ? []
                : [
                    `Not finished: ${read?.pdfs ?? 0} of ${read?.of ?? 0} PDFs are read, once for each. Call list_references again; it goes on from here.`,
                  ]),
            ].join('\n'),
          ),
          done: finished
            ? 'Looked at the references’ PDFs'
            : `Read ${read?.pdfs ?? 0} of ${read?.of ?? 0} PDFs of references so far`,
        };
      },
    },
    {
      name: 'read_reference',
      description:
        'What a cited paper says, from its PDF: the pages from from_page to to_page (at most 10; the first 3 when you give neither), or with words every place they are, with the page. Pages count from the PDF’s first page, whatever number is printed on them.',
      parameters: object(
        {
          reference: text('The citation key, as in the .bib file'),
          words: text('Find these words, in any case, instead of reading pages'),
          from_page: integer('First page to read'),
          to_page: integer('Last page to read'),
        },
        ['reference'],
      ),
      doing: (args) =>
        args.words
          ? `Searching ${short(args.reference)} for “${short(args.words)}”`
          : `Reading ${short(args.reference)}`,
      async run(args, signal): Promise<ToolResult> {
        const key = requiredText(args, 'reference').trim();
        const words = typeof args.words === 'string' ? args.words.trim() : '';
        if (words) {
          // After `--` nothing is taken for an option.
          const found = await ask<Matches>(['references', 'search', '--', key, words], signal);
          const lines = found.matches.map(({ page, text }) => `page ${page}: ${text}`);
          return {
            text: clip(
              [
                `${key}, “${found.title}”, ${found.pageCount} pages.`,
                ...(lines.length > 0 ? lines : ['Found nowhere in it. Try other words, or read.']),
                ...(found.more ? ['[There are more; search for something more exact.]'] : []),
              ].join('\n'),
            ),
            done: `Searched ${key} for “${short(words)}”`,
          };
        }
        const from = whole(args.from_page);
        const to = whole(args.to_page);
        if (from === undefined && to !== undefined) throw new ToolProblem('Give from_page too.');
        const pages = from === undefined ? [] : [`--pages=${from}${to ? `-${to}` : ''}`];
        const read = await ask<Pages>(['references', 'read', ...pages, '--', key], signal);
        const last = read.pages.at(-1)!.page;
        const first = read.pages[0]!.page;
        return {
          text: clip(
            [
              `${key}, “${read.title}”.`,
              ...read.pages.map(({ page, text }) => `[page ${page} of ${read.pageCount}]\n${text}`),
            ].join('\n\n'),
          ),
          done: `Read ${key}, ${first === last ? `page ${first}` : `pages ${first} to ${last}`}`,
        };
      },
    },
  ];
}
