/**
 * Everything the built-in agent can do: read the paper's files, and review through the palimtex
 * CLI (the same thin JSON wrapper over core every other agent uses), run in its own process so a
 * compile never holds up the window. No tool here writes a file of the paper, accepts, rejects or
 * resolves: the CLI gets only the subcommands below, each value as one `--option=value` argument.
 * What runs a command of the model's own (./run-command.ts) asks the person each time.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ATTACHMENTS_DIR,
  PICTURE_NOT_HERE,
  decodePaperText,
  fromProjectRel,
  hasProjectConfig,
  isContained,
  meaningsOf,
  pictureFile,
  plural,
  readCommentThreads,
  readCurrentState,
  readPaperNotes,
  removePaperNote,
  savePaperNote,
  checkWaitingIn,
  toPosix,
  unansweredComments,
  uncheckedChanges,
  whyNotDrawn,
  type CommentPicture,
} from '@palimtex/core';
import { MESSAGE_PICTURES, REVIEW_IDS, idsAmong, wholeId } from '../shared/agent.js';
import { fileKind, textFilesInOrder } from '../shared/project-files.js';
import type { PaperDto, ProjectFilesDto } from '../shared/protocol.js';
import type { AgentTool, ToolPicture, ToolResult } from './engine.js';
import { messagePictureAt, pictureIn } from './message-pictures.js';
import { checkNames, wordsOf } from './real-names.js';
import { CITES, citesOptions, createReferenceTools, referencePdfs } from './reference-tools.js';
import { runCommandTool, type RunCommandOptions } from './run-command.js';
import {
  AGENT_NAME,
  baseName,
  clip,
  guarded,
  idOf,
  integer,
  isPaperPath,
  listOf,
  numberedLines,
  object,
  pathHider,
  projectFile,
  requiredText,
  short,
  text,
  ToolProblem,
  whole,
  type PaperTool,
} from './tool-parts.js';

const MAX_FILE_BYTES = 2_000_000;
const DEFAULT_LINES = 400;
const MAX_MATCHES = 60;
/** Files a search reads, the paper's and the scripts first. */
const MAX_SEARCHED = 2000;
/** Files the overview names; folders with more data files than this many are summed up. */
const MAX_NAMED = 500;
const MAX_DATA_FILES_NAMED = 20;
const CLI_TIMEOUT_MS = 60_000;
/** A compile may run latexmk several times. */
const COMPILE_TIMEOUT_MS = 10 * 60_000;

export interface PaperToolsOptions {
  /** The PalimTeX project. */
  root: string;
  /** The palimtex CLI and the Node that runs it. */
  cli: { execPath: string; script: string; env: NodeJS.ProcessEnv };
  /** Set the paper up for review, asking the person first; false when they would rather not. */
  setUp(): Promise<boolean>;
  /** The paper as the window's left side lists it. */
  readPaper(): Promise<PaperDto>;
  /** Every file of the project, however much data there is in it. */
  findFiles(): Promise<ProjectFilesDto>;
  /** A picture file as a model can take it, made smaller if need be; undefined when it cannot be drawn. */
  readPicture(absFile: string): Promise<ToolPicture | undefined>;
  /** The file of a picture of a message typed in the Agent tab, when it is there. */
  messagePicture?(picture: CommentPicture): string | undefined;
  /** The notes changed (the Memory page shows them). */
  onNotesChanged(): void;
  /** What running a command needs of the window. */
  commands: Pick<RunCommandOptions, 'env' | 'personName' | 'onSaved'>;
}

type CliAnswer =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string }; numberNotes?: string[] };

class TooLarge extends ToolProblem {}

export function createPaperTools(options: PaperToolsOptions): AgentTool[] {
  const { root } = options;
  const hidePaths = pathHider(root);
  const projectFiles = async () => {
    const { files } = await options.findFiles();
    return files.map(toPosix).filter(isPaperPath);
  };
  const ownFiles = async () => textFilesInOrder(await projectFiles());

  const palimtex = (args: string[], signal: AbortSignal, timeoutMs = CLI_TIMEOUT_MS) =>
    runCli(options, args, signal, timeoutMs);

  /**
   * A command that records something. Stop does not cut it off once it has started: the chat has
   * to say what was recorded.
   */
  const record = (args: string[], signal: AbortSignal) => {
    if (signal.aborted) throw new ToolProblem('Stopped.');
    return runCli(options, args, undefined, CLI_TIMEOUT_MS);
  };

  /** A CLI answer as the model reads it. */
  const answer = (result: CliAnswer, done: string): ToolResult =>
    result.ok
      ? { text: clip(hidePaths(JSON.stringify(result.data))), done }
      : {
          text: hidePaths([result.error.message, ...(result.numberNotes ?? [])].join(' ')),
          done,
          failed: true,
        };

  /** An id as the model gave it, for palimtex, and the one its thing has now (`.:C004` is C004). */
  const numberOf = (args: Record<string, unknown>, name: string, shape: RegExp) => {
    const given = idOf(args, name, wholeId(shape));
    return { given, id: numberNow(given) };
  };
  const numberNow = (given: string) =>
    given.includes(':') ? (meaningsOf(readCurrentState(root), given)?.[0]?.id ?? given) : given;

  let askingToSetUp: Promise<boolean> | undefined;
  /** The person is asked once, for all sessions; Stop does not wait for the answer. */
  const needSetUp = async (signal: AbortSignal) => {
    const stopped = new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new ToolProblem('Stopped.'));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    askingToSetUp ??= options.setUp().finally(() => (askingToSetUp = undefined));
    if (await Promise.race([askingToSetUp, stopped])) return;
    throw new ToolProblem(
      'The person was asked and did not want to set this paper up for review now, so nothing can be recorded. Say so, and do not try again unless they ask.',
      'Not recorded: this paper is not set up for review.',
    );
  };

  const tool = ({ review, asWritten = [], maybeNew = [], ...definition }: PaperTool): AgentTool =>
    guarded(
      {
        ...definition,
        async run(args, signal, person) {
          if (review && !hasProjectConfig(root)) {
            if (review === 'read') {
              return {
                text: 'This paper is new to PalimTeX: nothing has been commented on or suggested yet.',
                done: definition.doing(args),
              };
            }
            await needSetUp(signal);
          }
          // Everything it names in what it records for the person has to be there (KF D113).
          if (review === 'needed') {
            await checkNames(root, wordsOf(args, asWritten, maybeNew), async () => [
              ...(await projectFiles()),
              ...referencePdfs(root),
            ]);
          }
          return definition.run(args, signal, person);
        },
      },
      hidePaths,
    );

  const tools: PaperTool[] = [
    {
      name: 'paper_overview',
      description:
        'The paper at a glance: its documents with title, sections in reading order and the file each is in, figures, bibliographies, and the project’s text files: the paper’s, then scripts, then data. A .tex file in notInAnyDocument is one the person started that the paper does not show yet: when they want it in, suggest an \\input of it where it belongs. Start here when you do not know the paper yet.',
      parameters: object({}),
      doing: () => 'Looking through the paper',
      async run() {
        const paper = await options.readPaper();
        const files = await ownFiles();
        const environments = pythonEnvironments(root, files);
        const unused = paper.unused.map(({ file }) => file);
        return {
          text: clip(
            JSON.stringify({
              ...overview(paper),
              files: filesAtAGlance(files),
              ...(unused.length > 0 ? { notInAnyDocument: unused } : {}),
              ...(environments.length > 0 ? { pythonEnvironments: environments } : {}),
            }),
          ),
          done: 'Looked through the paper',
        };
      },
    },
    {
      name: 'read_file',
      description: `A text file of the paper, with line numbers (they are not part of the text). At most ${DEFAULT_LINES} lines at a time unless you ask for more.`,
      parameters: object(
        {
          file: text('Path from the paper’s folder, e.g. sections/intro.tex'),
          from_line: integer('First line to read (1 by default)'),
          lines: integer(`How many lines (${DEFAULT_LINES} by default)`),
        },
        ['file'],
      ),
      doing: (args) => `Reading ${baseName(args.file)}`,
      async run(args) {
        const file = requiredText(args, 'file');
        const count = Math.max(1, whole(args.lines) ?? DEFAULT_LINES);
        const { text, part } = numberedLines(file, readTextFile(root, file), args.from_line, count);
        return { text: clip(text), done: `Read ${baseName(file)}${part}` };
      },
    },
    {
      name: 'search_paper',
      description:
        'Every place some words occur in the project’s text files (any case, plain words, not a pattern), with file and line: the paper’s files first, then scripts, then data. Use it to find where a claim, number, term, label or citation is repeated, or which script makes a figure (by its file name).',
      parameters: object({ words: text('The words to find') }, ['words']),
      doing: (args) => `Searching for “${short(args.words)}”`,
      async run(args) {
        const words = requiredText(args, 'words');
        const { matches, more, unread } = searchFiles(root, await ownFiles(), words);
        const text = [
          ...(matches.length > 0 ? matches : ['Found nowhere.']),
          ...(more ? ['[There are more; search for something more exact.]'] : []),
          ...(unread > 0
            ? [
                `[Not searched: ${plural(unread, 'file')}, too large or after the first ${MAX_SEARCHED}.]`,
              ]
            : []),
        ];
        return {
          text: clip(text.join('\n')),
          done: `Searched for “${short(words)}”`,
        };
      },
    },
    {
      name: 'look_at_picture',
      description:
        'See a picture of the paper: a PNG, JPEG or PDF figure. Look before you say anything about what a figure shows. For a comment made on a picture, read_request and read_comment give its file (picture.image) and the place on it the person means (picture.where). Pictures the person added to a comment, a reply, a request’s note or a message are listed with it as pictures: give the path of each.',
      parameters: object(
        {
          file: text(
            'Path from the paper’s folder, e.g. figures/plot.png; or the path of a picture the person added',
          ),
          suggestion: text('REV-…: the picture as this suggestion would make it'),
        },
        ['file'],
      ),
      doing: (args) => {
        const added = addedPicture(args.file);
        return added ? 'Looking at the picture added' : `Looking at ${baseName(args.file)}`;
      },
      async run(args) {
        const added = addedPicture(args.file);
        if (added) {
          const { picture, ofMessage } = added;
          const absFile = ofMessage
            ? options.messagePicture?.(picture)
            : pictureFile(root, picture);
          const missing = ofMessage ? MESSAGE_PICTURES.missing : PICTURE_NOT_HERE;
          // One a folder brought may be too large for this computer to draw.
          const problem = absFile && (await whyNotDrawn(absFile));
          const seen = absFile && !problem && (await options.readPicture(absFile));
          if (!seen) {
            throw new ToolProblem(
              `${problem || (absFile ? 'This picture could not be drawn here.' : missing)} Do not guess what it shows; say you could not look at it.`,
            );
          }
          const name = ofMessage ? undefined : nameOfPicture(root, picture);
          return {
            text: `The picture the person added${name ? `, “${name}”` : ''}.`,
            picture: seen,
            done: `Looked at ${name ?? 'the picture added'}`,
          };
        }
        const suggestion = args.suggestion
          ? numberOf(args, 'suggestion', REVIEW_IDS.suggestion).id
          : undefined;
        const { relPath, absFile } = suggestion
          ? suggestedPicture(root, requiredText(args, 'file'), suggestion)
          : existingFile(root, requiredText(args, 'file'));
        if (!PICTURE_FILE.test(relPath)) {
          throw new ToolProblem(`${relPath} is not a picture. read_file reads text files.`);
        }
        const picture = await options.readPicture(absFile);
        if (!picture) {
          throw new ToolProblem(
            `${relPath} could not be drawn here. Do not guess what it shows; say you could not look at it.`,
          );
        }
        return {
          text: `${relPath}, ${suggestion ? `as ${suggestion} would make it` : 'as it is now'}.`,
          picture,
          done: `Looked at ${baseName(relPath)}${suggestion ? ` as ${suggestion} would make it` : ''}`,
        };
      },
    },
    {
      name: 'open_items',
      review: 'read',
      description:
        'What is open in the review: requests nobody has finished, open comments (id, place, words, replies) and suggestions still waiting for the person.',
      parameters: object({}),
      doing: () => 'Looking at the review',
      async run(_args, signal) {
        const [requests, comments, suggestions] = await Promise.all([
          palimtex(['requests', 'list', '--open'], signal),
          palimtex(['comments', 'list', '--open', '--brief'], signal),
          palimtex(['revisions', 'list', '--pending'], signal),
        ]);
        const failed = [requests, comments, suggestions].find((result) => !result.ok);
        if (failed) return answer(failed, 'Looked at the review');
        const data = (result: CliAnswer) => (result.ok ? (result.data as object) : {});
        return answer(
          {
            ok: true,
            data: {
              ...data(requests),
              ...data(comments),
              suggestions: briefSuggestions(data(suggestions)),
            },
          },
          'Looked at the review',
        );
      },
    },
    {
      name: 'read_request',
      review: 'read',
      description:
        'One Send to Agent request: the person’s note, and each comment with its place and whole thread, what was just sent marked new; then changesToCheck, changes the person made themselves and wants checked.',
      parameters: object({ request_id: text('SEND-…') }, ['request_id']),
      doing: (args) => `Reading ${short(args.request_id)}`,
      async run(args, signal) {
        const { given, id } = numberOf(args, 'request_id', REVIEW_IDS.request);
        return answer(await palimtex(['requests', 'show', given], signal), `Read ${id}`);
      },
    },
    {
      name: 'read_comment',
      review: 'read',
      description:
        'One comment: its whole thread, the passage it is on, and earlier decisions about the same passage.',
      parameters: object({ comment_id: text('C…') }, ['comment_id']),
      doing: (args) => `Reading ${short(args.comment_id)}`,
      async run(args, signal) {
        const { given, id } = numberOf(args, 'comment_id', REVIEW_IDS.comment);
        const [thread, context] = await Promise.all([
          palimtex(['comments', 'thread', given], signal),
          palimtex(['context', `--comment=${given}`], signal),
        ]);
        if (!thread.ok) return answer(thread, `Read ${id}`);
        return answer(
          {
            ok: true,
            data: { ...(thread.data as object), context: context.ok ? context.data : null },
          },
          `Read ${id}`,
        );
      },
    },
    {
      name: 'reply_to_comment',
      review: 'needed',
      notable: true,
      description:
        'Answer a comment in its thread. The comment stays open for the person, with Approve and Instruct buttons on it. Ask here whatever you need to know about it, and say in if_approved what you will do if they only press Approve.',
      parameters: object(
        {
          comment_id: text('C…'),
          reply: text('Your answer, or your question with the choices you see'),
          if_approved: text(
            'What you will do when they approve: the choice you recommend, in one exact sentence. Give it whenever you propose or ask something; leave it out when nothing is left to do. Not for running a script: call run_command, which asks them itself, and go on with what it made.',
          ),
        },
        ['comment_id', 'reply'],
      ),
      doing: (args) => `Replying to ${short(args.comment_id)}`,
      async run(args, signal) {
        const { given, id } = numberOf(args, 'comment_id', REVIEW_IDS.comment);
        const reply = requiredText(args, 'reply');
        const result = await record(
          [
            'comments',
            'reply',
            given,
            `--body=${reply}`,
            ...(typeof args.if_approved === 'string' && args.if_approved.trim()
              ? [`--if-approved=${args.if_approved}`]
              : []),
            ...asAgent(),
          ],
          signal,
        );
        return result.ok
          ? { text: `Replied to ${id}.`, done: `Replied to ${id}` }
          : answer(result, `Reply to ${id}`);
      },
    },
    {
      name: 'add_comment',
      review: 'needed',
      asWritten: ['file', 'quote', 'todo', 'cites'],
      notable: true,
      description:
        'Put a comment on words of a .tex or .bib file, for a question or something the author should look at.',
      parameters: object(
        {
          file: text('Path from the paper’s folder'),
          quote: text('The words it is about, copied exactly; they must occur once in the file'),
          comment: text('What you want to say'),
          todo: {
            type: 'string',
            enum: ['verify', 'evidence', 'write'],
            description:
              'Suggest it as a task for the author: check a fact, add evidence, or write something',
          },
          cites: CITES,
        },
        ['file', 'quote', 'comment'],
      ),
      doing: (args) => `Commenting on ${baseName(args.file)}`,
      async run(args, signal) {
        const file = projectFile(root, requiredText(args, 'file'));
        const comment = requiredText(args, 'comment');
        const todo = typeof args.todo === 'string' ? [`--suggest-todo=${args.todo}`] : [];
        const result = await record(
          [
            'comments',
            'add',
            `--file=${file}`,
            `--quote=${requiredText(args, 'quote')}`,
            `--body=${comment}`,
            ...todo,
            ...citesOptions(args.cites),
            ...asAgent(),
          ],
          signal,
        );
        if (!result.ok) return answer(result, `Comment on ${baseName(file)}`);
        const id = String((result.data as { commentId?: unknown }).commentId);
        return { text: `Added ${id}.`, done: `Commented on ${baseName(file)}, ${id}` };
      },
    },
    {
      name: 'suggest_edits',
      review: 'needed',
      asWritten: ['file', 'original', 'replacement', 'before', 'after', 'group', 'check'],
      notable: true,
      description:
        'Record suggested edits for the person to accept or reject. Nothing in the paper changes. With check, nothing is recorded either and the person sees nothing: the edits are only checked, or compiled too, and you must call it again without check to suggest them. It takes any text file of the project, also a script that draws a figure, and makes a new one when file names one that is not there yet and original is empty.',
      parameters: object(
        {
          summary: text('What these edits do, in a few words'),
          edits: {
            type: 'array',
            minItems: 1,
            items: object(
              {
                file: text('Path from the paper’s folder'),
                original: text('The exact text to change, without line numbers; empty to insert'),
                replacement: text('The new text; empty to delete'),
                before: text(
                  'Text right before it, when original occurs more than once or is empty',
                ),
                after: text('Text right after it, likewise'),
                reason: text('Why, in one sentence for the person'),
                comment_ids: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'The comments it answers (C…)',
                },
                group: text(
                  'The same word for edits that must be accepted together; scripts are kept apart from the paper’s own files',
                ),
              },
              ['file', 'original', 'replacement', 'reason'],
            ),
          },
          replaces: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Suggestions (REV-…) still waiting that these take the place of: your own, or changes the person sent you to check',
          },
          check: {
            type: 'string',
            enum: ['only', 'compile'],
            description:
              'only: say where each edit lands and what is wrong. compile: also compile the paper with them.',
          },
        },
        ['summary', 'edits'],
      ),
      doing: (args) =>
        args.check
          ? 'Checking suggestions'
          : `Suggesting ${plural(listOf(args.edits).length, 'edit')}`,
      // A compile takes minutes, and only looks.
      run: (args, signal) =>
        args.check ? suggestEdits(args, signal) : inTurn(() => suggestEdits(args, signal)),
    },
    {
      name: 'change_is_right',
      review: 'needed',
      notable: true,
      description:
        'Say a change the person made themselves and sent you to check (changesToCheck in read_request) is right as it is: spelling, grammar, and it agrees with the rest of the paper. For one that is wrong, call suggest_edits with your corrected wording and its id in replaces instead.',
      parameters: object(
        {
          request_id: text('SEND-…'),
          suggestion: text('REV-…, from changesToCheck'),
          note: text('What you checked, in one sentence for the person'),
        },
        ['request_id', 'suggestion'],
      ),
      doing: (args) => `Checking ${short(args.suggestion)}`,
      async run(args, signal) {
        const request = numberOf(args, 'request_id', REVIEW_IDS.request);
        const { given, id: suggestion } = numberOf(args, 'suggestion', REVIEW_IDS.suggestion);
        const note = typeof args.note === 'string' ? args.note.trim() : '';
        const result = await record(
          [
            'requests',
            'checked',
            request.given,
            given,
            ...(note ? [`--note=${note}`] : []),
            `--author=${AGENT_NAME}`,
          ],
          signal,
        );
        return result.ok
          ? {
              text: `${suggestion} is right as it is: the person sees that you checked it.`,
              done: `Checked ${suggestion}: right as it is`,
            }
          : answer(result, `Check ${suggestion}`);
      },
    },
    {
      name: 'check_paper',
      review: 'needed',
      description:
        'Check the paper for broken citations, references, missing files and syntax, optionally with one batch of suggestions applied (BATCH-…), and optionally by compiling it in a copy.',
      parameters: object({
        compile: { type: 'boolean', description: 'Also compile it (slower)' },
        batch_id: text('BATCH-…: the paper with these suggestions'),
      }),
      doing: (args) => (args.compile ? 'Compiling the paper to check it' : 'Checking the paper'),
      async run(args, signal) {
        const batch = args.batch_id
          ? [`--batch=${numberOf(args, 'batch_id', REVIEW_IDS.batch).given}`]
          : [];
        const compile = args.compile === true;
        return answer(
          await palimtex(
            ['verify', ...batch, ...(compile ? ['--compile'] : [])],
            signal,
            compile ? COMPILE_TIMEOUT_MS : CLI_TIMEOUT_MS,
          ),
          compile ? 'Compiled the paper to check it' : 'Checked the paper',
        );
      },
    },
    {
      name: 'search_history',
      review: 'read',
      description:
        'Earlier comments, suggestions and decisions that mention some words, also settled and rejected ones. Look before reopening something that was decided.',
      parameters: object({ words: text('The words to find') }, ['words']),
      doing: () => 'Looking at earlier decisions',
      async run(args, signal) {
        const words = requiredText(args, 'words');
        if (words.startsWith('-')) throw new ToolProblem('Search for words, not an option.');
        return answer(
          await palimtex(['history', 'search', words, '--limit=12'], signal),
          'Looked at earlier decisions',
        );
      },
    },
    {
      name: 'finish_request',
      review: 'needed',
      notable: true,
      description:
        'Say a request is finished, once every comment in it has its answer and every change it sent to be checked is checked. The summary is shown to the person at the top of Review.',
      parameters: object(
        { request_id: text('SEND-…'), summary: text('What changed and what is still open') },
        ['request_id', 'summary'],
      ),
      doing: (args) => `Finishing ${short(args.request_id)}`,
      async run(args, signal) {
        const { given, id } = numberOf(args, 'request_id', REVIEW_IDS.request);
        const summary = requiredText(args, 'summary');
        const { state, threads } = readCommentThreads(root);
        const unanswered = unansweredComments(state, threads, id);
        if (unanswered.length > 0) {
          throw new ToolProblem(
            `${id} is not finished: you recorded no suggestion and no reply for ${unanswered.join(', ')}, so the person would find nothing there. Answer each with suggest_edits (without check, its id in comment_ids) or reply_to_comment, then finish.`,
            `Not finished yet: ${unanswered.join(', ')} ${unanswered.length === 1 ? 'has' : 'have'} no answer.`,
          );
        }
        const unchecked = uncheckedChanges(state, id);
        if (unchecked.length > 0) {
          throw new ToolProblem(
            `${id} is not finished: ${unchecked.join(', ')} ${unchecked.length === 1 ? 'was' : 'were'} sent to be checked and you said nothing of ${unchecked.length === 1 ? 'it' : 'them'}. For each, call change_is_right, or suggest_edits with your corrected wording and its id in replaces; then finish.`,
            `Not finished yet: ${unchecked.join(', ')} not checked.`,
          );
        }
        const result = await record(
          ['requests', 'done', given, `--note=${summary}`, ...asAgent()],
          signal,
        );
        return result.ok
          ? { text: `${id} is finished.`, done: `Finished ${id}` }
          : answer(result, `Finish ${id}`);
      },
    },
    {
      name: 'remember',
      review: 'needed',
      notable: true,
      description:
        'Keep a short note about this paper for every later conversation. Only lasting choices the person stated.',
      parameters: object({ note: text('One fact, as a short sentence') }, ['note']),
      doing: () => 'Remembering',
      async run(args) {
        const { note, added } = savePaperNote(root, {
          text: requiredText(args, 'note'),
          savedBy: { kind: 'agent', name: AGENT_NAME },
        });
        if (added) options.onNotesChanged();
        return added
          ? { text: `Remembered (${note.id}).`, done: `Remembered: ${note.text}` }
          : { text: 'You already remember that.', done: `Already remembered: ${note.text}` };
      },
    },
    {
      name: 'forget',
      notable: true,
      description:
        'Take back a note about this paper that no longer holds, when the person says so.',
      parameters: object({ note_id: text('note-…') }, ['note_id']),
      doing: () => 'Forgetting a note',
      async run(args) {
        const id = idOf(args, 'note_id', /^note-[0-9a-f]+$/);
        const note = readPaperNotes(root).find((candidate) => candidate.id === id);
        if (!note) throw new ToolProblem('There is no such note.');
        removePaperNote(root, id);
        options.onNotesChanged();
        return { text: 'Forgotten.', done: `Forgot: ${note.text}` };
      },
    },
    runCommandTool({ ...options.commands, root, readPaper: options.readPaper, projectFiles }),
    ...createReferenceTools(async <T>(args: string[], signal: AbortSignal) => {
      const result = await palimtex(args, signal);
      if (!result.ok) throw new ToolProblem(result.error.message);
      return JSON.parse(hidePaths(JSON.stringify(result.data))) as T;
    }),
  ];

  let lastSuggestion: Promise<unknown> = Promise.resolve();
  /**
   * One after another, whichever session they are from: each is checked against what already
   * waits on the same words, so nothing may be recorded between its check and its record.
   */
  function inTurn<T>(suggest: () => Promise<T>): Promise<T> {
    const mine = lastSuggestion.then(suggest, suggest);
    lastSuggestion = mine;
    return mine;
  }

  async function suggestEdits(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const edits = listOf(args.edits);
    if (edits.length === 0) throw new ToolProblem('There are no edits.');
    // A group links suggestions of the whole project: the same word in a later call is another.
    const call = randomBytes(4).toString('hex');
    const proposal = {
      batchName: requiredText(args, 'summary'),
      revisions: edits.map((edit) => {
        const file = projectFile(root, requiredText(edit, 'file'));
        const original = typeof edit.original === 'string' ? edit.original : '';
        const replacement = typeof edit.replacement === 'string' ? edit.replacement : '';
        return {
          commentIds: (Array.isArray(edit.comment_ids) ? edit.comment_ids : []).map(String),
          explanation: typeof edit.reason === 'string' ? edit.reason : undefined,
          // The paper's files and the scripts apart: a run accepts the scripts alone (KF D103).
          ...(typeof edit.group === 'string' && edit.group
            ? { groupId: `${call}-${edit.group}${fileKind(file) === 'paper' ? '' : '-scripts'}` }
            : {}),
          sourceOps: [
            {
              relPath: file,
              expectedOriginal: original,
              replacement,
              ...(typeof edit.before === 'string' && edit.before
                ? { contextPrefix: edit.before }
                : {}),
              ...(typeof edit.after === 'string' && edit.after
                ? { contextSuffix: edit.after }
                : {}),
            },
          ],
        };
      }),
    };
    const check = args.check === 'only' || args.check === 'compile' ? args.check : undefined;
    const replaces = (Array.isArray(args.replaces) ? args.replaces : []).map(String);
    const what = plural(edits.length, 'edit');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-'));
    try {
      const file = path.join(scratch, 'suggestions.json');
      fs.writeFileSync(file, JSON.stringify(proposal));
      const propose = [
        'revisions',
        'propose',
        `--file=${file}`,
        `--author=${AGENT_NAME}`,
        ...(replaces.length > 0 ? [`--replaces=${replaces.join(',')}`] : []),
      ];
      const draft = await palimtex(
        [...propose, '--dry-run', ...(check === 'compile' ? ['--compile'] : [])],
        signal,
        check === 'compile' ? COMPILE_TIMEOUT_MS : CLI_TIMEOUT_MS,
      );
      if (!draft.ok) refuseOwnWords(draft.error);
      if (check) {
        const checked = answer(
          draft,
          `Checked ${what}${check === 'compile' ? ' by compiling' : ''}; nothing is suggested yet`,
        );
        // First, not last: a model read "ok" in the long answer and told the person it had
        // recorded what it had only checked (KF D69).
        return checked.failed
          ? checked
          : {
              ...checked,
              text: `ONLY CHECKED. Nothing is recorded and the person sees no suggestion. If the check below is fine, call suggest_edits again with the same edits and without check.\n${checked.text}`,
            };
      }
      if (!draft.ok) return answer(draft, `Suggest ${what}`);
      const overlapping = waitingOnSameWords(draft.data);
      const toCheck = overlapping.filter(
        (id) =>
          !replaces.includes(id) &&
          checkWaitingIn(readCurrentState(root).agentRequests.values(), id),
      );
      if (toCheck.length > 0) {
        throw new ToolProblem(
          `${toCheck.join(', ')} ${toCheck.length === 1 ? 'is a change' : 'are changes'} the person sent you to check, on the same words. Put your corrected wording in its place: call this again with replaces: ${JSON.stringify(toCheck)}.`,
          `${toCheck.join(', ')} ${toCheck.length === 1 ? 'is' : 'are'} on the same words.`,
        );
      }
      const result = await record(propose, signal);
      if (!result.ok) return answer(result, `Suggest ${what}`);
      const { batch, revisions, warnings } = result.data as {
        batch: { batchId: string };
        revisions: { revisionId: string }[];
        warnings?: unknown;
      };
      const ids = revisions.map((revision) => revision.revisionId);
      const replaced = replaces.map(numberNow).join(', ');
      return {
        text: hidePaths(
          JSON.stringify({
            batch: batch.batchId,
            suggestions: ids,
            waiting: 'for the person',
            ...(overlapping.length > 0 ? { onTheSameWordsAs: overlapping } : {}),
            warnings,
          }),
        ),
        done: `Suggested ${what}: ${ids.join(', ')}${replaced ? ` instead of ${replaced}` : ''}`,
      };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  return tools.map(tool);
}

/** Core's refusal of a second suggestion on the same words (KF D131), as this agent is to answer it. */
function refuseOwnWords({ code, message }: { code: string; message: string }): void {
  if (code !== 'OWN_SUGGESTION_WAITS') return;
  const own = [...new Set(message.match(idsAmong(REVIEW_IDS.suggestion)) ?? [])];
  const [is, waits] =
    own.length === 1 ? ['is your own suggestion', 'waits'] : ['are your own suggestions', 'wait'];
  throw new ToolProblem(
    `${own.join(', ')} ${is} for the same words and still ${waits}. The person can accept only one: call this again with replaces: ${JSON.stringify(own)} and edits that make the whole change, to put this in its place.`,
    `${own.join(', ')} still ${waits} on the same words.`,
  );
}

/** The suggestions already waiting on words a checked draft would change too. */
function waitingOnSameWords(preview: unknown): string[] {
  const { conflicts } = preview as { conflicts: { kind: string; revisionIds: string[] }[] };
  return [
    ...new Set(
      conflicts
        .filter((conflict) => conflict.kind === 'pending_op_overlap')
        .flatMap((conflict) => conflict.revisionIds)
        .filter((id) => id.startsWith('REV-')),
    ),
  ];
}

const asAgent = () => [`--author=${AGENT_NAME}`, '--actor-kind=agent'];

// ---------------------------------------------------------------------------------------------
// The CLI.

/** One command of the palimtex CLI on a project, in its own process. */
export function runCli(
  options: Pick<PaperToolsOptions, 'root' | 'cli'>,
  args: string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<CliAnswer> {
  const { execPath, script, env } = options.cli;
  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [script, `--project=${options.root}`, ...args], {
      cwd: options.root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: timeoutMs,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
    child.on('error', (error) => reject(signal?.aborted ? new ToolProblem('Stopped.') : error));
    child.on('close', (code, killedBy) => {
      try {
        resolve(JSON.parse(out) as CliAnswer);
      } catch {
        reject(
          new ToolProblem(
            killedBy
              ? `This took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.`
              : `palimtex ended with ${code} and no answer. ${err.trim().slice(-500)}`.trim(),
          ),
        );
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The paper's files.

/** What a figure can be; the system draws those a model does not take itself. */
const PICTURE_FILE = /\.(png|jpe?g|gif|webp|pdf|tiff?|bmp|svg|eps)$/i;

function existingFile(
  root: string,
  file: string,
): { relPath: string; absFile: string; size: number } {
  const relPath = projectFile(root, file);
  const absFile = fromProjectRel(root, relPath);
  let size: number;
  try {
    const stat = fs.statSync(absFile);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch {
    throw new ToolProblem(`There is no file ${relPath}. paper_overview lists the files.`);
  }
  // A link out of the folder is not the paper's either.
  if (!isContained(fs.realpathSync(root), fs.realpathSync(absFile))) {
    throw new ToolProblem(`${file} is not a file of the paper.`);
  }
  return { relPath, absFile, size };
}

/** A picture people add, by the path given with it: a comment's (the CLI's), or a message's. */
function addedPicture(file: unknown): { picture: CommentPicture; ofMessage: boolean } | undefined {
  const ofMessage = messagePictureAt(file);
  const picture = ofMessage ?? pictureIn(ATTACHMENTS_DIR, file);
  return picture && { picture, ofMessage: ofMessage !== undefined };
}

/** What a picture was called when it was added, where the review says so. */
function nameOfPicture(root: string, { sha256 }: CommentPicture): string | undefined {
  const { comments, agentRequests } = readCurrentState(root);
  const entries = [...comments.values()].flatMap((comment) => [comment, ...comment.replies]);
  return [...entries, ...agentRequests.values()]
    .flatMap(({ pictures = [] }) => pictures)
    .find((picture) => picture.sha256 === sha256 && picture.name)?.name;
}

/** A picture a suggestion brings, kept with the review until it is decided on. */
function suggestedPicture(
  root: string,
  file: string,
  id: string,
): { relPath: string; absFile: string } {
  const relPath = projectFile(root, file);
  const op = readCurrentState(root)
    .revisions.get(id)
    ?.assetOps.find((candidate) => toPosix(candidate.targetRelPath) === relPath);
  const absFile = op?.stagedRelPath ? fromProjectRel(root, op.stagedRelPath) : undefined;
  if (!absFile || !fs.existsSync(absFile)) {
    throw new ToolProblem(`${id} brings no picture ${relPath} that still waits.`);
  }
  return { relPath, absFile };
}

/** The Python environments kept beside the scripts or above them; no list of files names them. */
function pythonEnvironments(root: string, files: readonly string[]): string[] {
  const folders = new Set(['.']);
  for (const file of files) {
    if (fileKind(file) !== 'script') continue;
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir))
      folders.add(dir);
  }
  return [...folders].flatMap((folder) =>
    ['.venv', 'venv', 'env']
      .map((name) => path.posix.join(folder, name))
      .filter((dir) => fs.existsSync(fromProjectRel(root, `${dir}/pyvenv.cfg`))),
  );
}

function readTextFile(root: string, file: string): string {
  const { relPath, absFile, size } = existingFile(root, file);
  if (size > MAX_FILE_BYTES) throw new TooLarge(`${relPath} is too large to read.`);
  const content = fs.readFileSync(absFile);
  if (content.includes(0)) throw new ToolProblem(`${relPath} is not a text file.`);
  return decodePaperText(content).text;
}

/** Text files for the overview: each by name, but a folder full of data in one line. */
function filesAtAGlance(files: readonly string[]): string[] {
  const data = new Map<string, string[]>();
  const named: string[] = [];
  for (const file of files) {
    if (fileKind(file) !== 'data') {
      named.push(file);
      continue;
    }
    const folder = path.posix.dirname(file);
    if (!data.has(folder)) data.set(folder, []);
    data.get(folder)!.push(file);
  }
  for (const [folder, inIt] of data) {
    if (inIt.length <= MAX_DATA_FILES_NAMED) named.push(...inIt);
    else named.push(`${folder}/ (${inIt.length} data files, such as ${baseName(inIt[0])})`);
  }
  return named.length <= MAX_NAMED
    ? named
    : [...named.slice(0, MAX_NAMED), `[${named.length - MAX_NAMED} more files are not listed.]`];
}

function searchFiles(
  root: string,
  files: readonly string[],
  words: string,
): { matches: string[]; more: boolean; unread: number } {
  const wanted = words.toLocaleLowerCase();
  const matches: string[] = [];
  let unread = Math.max(0, files.length - MAX_SEARCHED);
  for (const file of files.slice(0, MAX_SEARCHED)) {
    let content: string;
    try {
      content = readTextFile(root, file);
    } catch (error) {
      if (error instanceof TooLarge) unread++;
      continue;
    }
    for (const [index, line] of content.split(/\r\n|\n|\r/).entries()) {
      const at = line.toLocaleLowerCase().indexOf(wanted);
      if (at < 0) continue;
      if (matches.length >= MAX_MATCHES) return { matches, more: true, unread };
      const from = Math.max(0, at - 120);
      const excerpt = line.slice(from, at + words.length + 120).trim();
      matches.push(`${file}:${index + 1}: ${from > 0 ? '…' : ''}${excerpt}`);
    }
  }
  return { matches, more: false, unread };
}

function overview(paper: PaperDto) {
  return {
    documents: paper.documents.map((document) => ({
      file: document.path,
      role: document.role,
      title: document.title,
      sections: document.contents
        .filter((place) => place.kind !== 'front')
        .map((place) => `${'  '.repeat(place.level)}${place.title || place.file} (${place.file})`),
      figures: document.figures.map((figure) => `${figure.name} (${figure.file})`),
      bibliographies: document.bibliographies.map((bib) => `${bib.path}, ${bib.entries} entries`),
    })),
  };
}

function briefSuggestions(data: { revisions?: unknown }): unknown[] {
  return (
    listOf(data.revisions) as {
      revisionId?: string;
      batchId?: string;
      commentIds?: string[];
      explanation?: string;
      status?: string;
      sourceOps?: { relPath: string; expectedOriginal: string; replacement: string }[];
    }[]
  ).map((revision) => ({
    id: revision.revisionId,
    batch: revision.batchId,
    answers: revision.commentIds,
    reason: revision.explanation,
    status: revision.status,
    changes: (revision.sourceOps ?? []).map((op) => ({
      file: op.relPath,
      from: short(op.expectedOriginal, 200),
      to: short(op.replacement, 200),
    })),
  }));
}
