/**
 * Running a command the agent wrote, once the person has read it and said yes (KF D81): a script
 * that draws a figure or works out a number. A command can do anything the person can, so each is
 * asked about. What it does to the paper's own files is put back and waits in Review like every
 * other suggestion.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  acceptRevisions,
  assertLettersKept,
  assertUtf8Files,
  assertWholeFileFits,
  batchWriter,
  buildDiffSourceOps,
  decodePaperText,
  encodePaperText,
  errorMessage,
  formatRevisionDiff,
  fromProjectRel,
  isContained,
  isSameWriter,
  notToBeConverted,
  ownSuggestionsOn,
  plural,
  proposeRevisions,
  readCurrentState,
  reviewSettings,
  revisionsToAccept,
  sha256,
  stageAsset,
  supersedeRevisions,
  toPosix,
  writerHere,
  type ProposeRevisionsInput,
  type Revision,
} from '@palimtex/core';
import { currentPlatform } from '../platform/index.js';
import { RUN_EVERYTHING, type AgentAlways } from '../shared/agent.js';
import { fileKind } from '../shared/project-files.js';
import type { PaperDto } from '../shared/protocol.js';
import { similarRun } from './allowed-runs.js';
import { CommandOutput } from './command-output.js';
import { CLOSING, type Agreed, type ToolResult } from './engine.js';
import {
  assertCanBePutBack,
  isSamePicture,
  isFigure,
  KeptFiles,
  oldPictures,
  paperFiles,
  readByPaper,
  writtenSince,
  type ChangedFile,
} from './kept-files.js';
import {
  AGENT_NAME,
  baseName,
  object,
  pathHider,
  requiredText,
  short,
  text,
  ToolProblem,
  type PaperTool,
} from './tool-parts.js';

const MAX_COMMAND_CHARS = 4000;
/** Of what it writes: for the person to follow, and for the model. */
const SHOWN_CHARS = 8000;
const TOLD_CHARS = 16_000;
const SHOW_EVERY_MS = 150;
const MAX_FILES_NAMED = 30;
/**
 * A table or a drawing the paper reads is suggested as its text up to this size, so that accepting
 * never writes over what was typed into it since; a longer one goes as a file, and that is said.
 */
const MAX_SHOWN_AS_TEXT = 2_000_000;
/** Something it left running may hold its output open after it ended. */
const WAIT_FOR_OUTPUT_MS = 1000;

export interface RunCommandOptions {
  root: string;
  /** The environment of the person's own terminal. */
  env: NodeJS.ProcessEnv;
  readPaper(): Promise<PaperDto>;
  /** Every file of the project, as relative paths with `/`. */
  projectFiles(): Promise<string[]>;
  /** The person's name, for the suggestions they accept with a command. */
  personName(): string;
  /** Tells each file saved in this window from now on, until the function it returns is called. */
  onSaved(listener: (absFile: string) => void): () => void;
}

export function runCommandTool(options: RunCommandOptions): PaperTool {
  const { root } = options;
  const hidePaths = pathHider(root);

  let last: Promise<unknown> = Promise.resolve();
  /** One at a time, whichever session it is from: each puts back what it alone did. */
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const mine = last.then(run, run);
    last = mine;
    return mine;
  }

  return {
    name: 'run_command',
    review: 'needed',
    asWritten: ['command', 'folder'],
    maybeNew: ['why'],
    notable: true,
    asks: true,
    description:
      'Run a command on the person’s computer, mainly a script of the project that makes a figure or works out a number. The person sees the exact command and your reason, and it runs only if they say yes; so ask for one run that does the job, not for many small looks. It runs in their own shell, with their programs, and nothing can be typed into it. What it changes in the paper’s own files (LaTeX, bibliography, notes, the figures, tables and drawings it reads) is put back and suggested to them instead; new files stay. Not for changing files, installing things nobody asked for, or palimtex.',
    parameters: object(
      {
        command: text(
          'The command exactly as it would be typed in a terminal, e.g. python plot_dose.py. Use the project’s own environment when paper_overview names one, e.g. .venv/bin/python',
        ),
        folder: text('The folder to run it in, from the paper’s folder (its top by default)'),
        why: text('What it is for, in one short sentence for the person'),
        with_suggestions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Suggestions (REV-…) to scripts or data that still wait and that this run needs: the person sees them with the command, and one yes accepts them too',
        },
        comment_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'The comments (C…) that the figures or files it changes answer',
        },
      },
      ['command', 'why'],
    ),
    doing: (args) => `Running ${short(args.command, 80)}`,
    async run(args, signal, person) {
      const command = commandOf(args);
      const folder = folderOf(root, args.folder);
      const why = requiredText(args, 'why').trim();
      const commentIds = idsOf(args.comment_ids);
      const changes = scriptChanges(root, idsOf(args.with_suggestions));
      const similar = similarRun(root, command, folder);
      const agreed = await person?.ask(
        {
          what: 'run',
          subject: command,
          where: folder,
          why,
          ...(similar.script ? { similar: similar.name } : {}),
          parts: changes.map(({ id, files, diff }) => ({
            title: files.map(baseName).join(', '),
            detail: id,
            text: diff,
            diff: true,
          })),
        },
        signal,
        { run: similar, by: standingYes(root, changes) },
      );
      if (!agreed) {
        return {
          text: 'The person did not want this run. Do not ask for the same again; their next message may say what they want instead.',
          done: 'Not run',
        };
      }
      return inTurn(() => runAgreed({ command, folder, why, commentIds, changes }, agreed));
    },
  };

  async function runAgreed(
    run: {
      command: string;
      folder: string;
      why: string;
      commentIds: string[];
      changes: ScriptChange[];
    },
    agreed: Agreed,
  ): Promise<ToolResult> {
    const { command, folder, changes } = run;
    const { stopped } = agreed;
    if (stopped.aborted) {
      agreed.end('stopped', 'Stopped before it ran.');
      return { text: 'The person stopped it before it ran.', done: 'Stopped' };
    }
    let kept: KeptFiles | undefined;
    const saved = new Set<string>();
    const stopListening = options.onSaved((absFile) =>
      saved.add(toPosix(path.relative(root, absFile))),
    );
    let changed: ChangedFile[] | undefined;
    const putBack = () => kept && (changed ??= kept.putBack(saved));
    try {
      const filesBefore = await options.projectFiles();
      const read = readByPaper(root, filesBefore);
      // Its texts first: with one that cannot be read, the paper cannot be looked at either.
      const texts = filesBefore.filter((file) => fileKind(file) === 'paper' || read.has(file));
      assertCanBePutBack(root, texts);
      const paper = await options.readPaper();
      const ofPaper = paperFiles(paper, filesBefore, read);
      assertCanBePutBack(root, ofPaper);
      acceptChanges(changes, command, agreed.allowed);
      // After that: what the person accepts for the run may be a file the paper reads, and stays.
      kept = new KeptFiles(root, ofPaper);
      const acceptedBefore = acceptedFiles(root);
      const isWritten = writtenSince(root, filesBefore);
      const ended = await runInShell(command, folder, agreed, putBack);
      // Suggestions the person accepted in Review meanwhile are their own doing too.
      for (const [file, count] of acceptedFiles(root))
        if (count !== acceptedBefore.get(file)) saved.add(file);
      putBack();

      const worked = ended.code === 0 && !stopped.aborted;
      const { suggested, refused, onlyMarks } = worked
        ? suggestMade(changed ?? [], run)
        : { suggested: [], refused: [], onlyMarks: [] };
      const whole = suggested.filter((made) => made.whole).map(({ file }) => file);
      const gone = (changed ?? []).filter(({ now }) => !now).map(({ file }) => file);
      const before = new Set(filesBefore);
      const filesNow = await options.projectFiles();
      const added = filesNow.filter((file) => !before.has(file));
      const apart = new Set([...kept.files, ...saved]);
      const wrote = filesNow.filter(
        (file) => before.has(file) && !apart.has(file) && isWritten(file),
      );
      // Not the paper's as far as anything shows, so not put back: it is said that they are gone.
      const deleted = filesBefore.filter((file) => !apart.has(file) && !isThere(root, file));
      const told = new Set([
        ...[...suggested, ...refused].map(({ file }) => file),
        ...onlyMarks,
        ...gone,
        ...saved,
      ]);
      const same = worked ? kept.files.filter((file) => !told.has(file) && isWritten(file)) : [];
      // A script may draw only what another step turns into the picture the paper shows (KF D103).
      const old = worked ? oldPictures(paper, [...wrote, ...added], isWritten) : [];
      const time =
        ended.seconds < 1 ? 'under a second' : plural(Math.round(ended.seconds), 'second');

      const forPerson = [
        stopped.aborted
          ? `Stopped after ${time}.`
          : worked
            ? `Done in ${time}.`
            : `Ended with an error after ${time} (${ended.how}).`,
        ...(suggested.length > 0
          ? [
              `In Review: ${suggested.map(({ file, id }) => `${baseName(file)}, ${id}`).join('; ')}.`,
            ]
          : []),
        ...(!worked && changed?.length
          ? [
              `What it did to ${changed.map(({ file }) => baseName(file)).join(', ')} was taken back.`,
            ]
          : []),
        ...refused.map(
          ({ file, why }) => `What it did to ${baseName(file)} was taken back. ${why}`,
        ),
        ...(wrote.length > 0 ? [`It wrote ${named(wrote.map(baseName), 5)}.`] : []),
        ...(added.length > 0 ? [`New: ${named(added.map(baseName), 5)}.`] : []),
        ...(deleted.length > 0 ? [`It deleted ${named(deleted.map(baseName), 5)}.`] : []),
        ...(gone.length > 0
          ? [`It deleted ${named(gone.map(baseName), 5)}; that was put back.`]
          : []),
        ...(old.length > 0
          ? [
              `The paper’s ${named(old.map(baseName), 5)} ${old.length === 1 ? 'is still the old one' : 'are still the old ones'}.`,
            ]
          : []),
      ].join(' ');
      agreed.end(stopped.aborted ? 'stopped' : worked ? 'done' : 'failed', forPerson);

      const forModel = [
        stopped.aborted
          ? `The person stopped it after ${time}.`
          : `It ended after ${time}: ${ended.how}.`,
        ...(changes.length > 0
          ? [`The person accepted ${changes.map(({ id }) => id).join(', ')} with it.`]
          : []),
        ...(suggested.length > 0
          ? [
              `What it changed in the paper’s files is suggested to the person, and the files are as before until they accept: ${suggested
                .map(
                  ({ file, id, insteadOf }) =>
                    `${file} (${id}${insteadOf.length > 0 ? `, instead of ${insteadOf.join(', ')}` : ''})`,
                )
                .join(
                  ', ',
                )}.${whole.length > 0 ? ` ${whole.join(', ')} ${whole.length === 1 ? 'goes as a whole file' : 'go as whole files'}: accepting replaces all of it, and changes made to it since are not kept.` : ''} See a picture with look_at_picture and its suggestion before you say what it shows.`,
            ]
          : []),
        ...(!worked && changed?.length
          ? [
              `It had changed ${changed.map(({ file }) => file).join(', ')}; that was put back and is not suggested.`,
            ]
          : []),
        ...refused.map(
          ({ file, why }) => `What it did to ${file} was put back and is not suggested. ${why}`,
        ),
        ...(gone.length > 0 ? [`It deleted ${gone.join(', ')}; put back.`] : []),
        ...(onlyMarks.length > 0
          ? [
              `It changed only the byte-order mark (an invisible sign some programs begin a file with) of ${onlyMarks.join(', ')}; that was put back and is not suggested.`,
            ]
          : []),
        // Not beside files it wrote: one of them may be the paper's, though nothing here shows it.
        ...(worked &&
        [suggested, refused, onlyMarks, gone, wrote, added, deleted].every(
          (files) => files.length === 0,
        )
          ? ['Nothing in the paper’s own files changed.']
          : []),
        ...(same.length > 0
          ? [
              `Made anew and the same as before, so there is no suggestion for ${same.length === 1 ? 'it' : 'them'}: ${named(same, MAX_FILES_NAMED)}.`,
            ]
          : []),
        ...(wrote.length > 0
          ? [`It wrote these files of the project: ${named(wrote, MAX_FILES_NAMED)}.`]
          : []),
        ...(added.length > 0 ? [`New files: ${named(added, MAX_FILES_NAMED)}.`] : []),
        ...(deleted.length > 0
          ? [`It deleted these files of the project: ${named(deleted, MAX_FILES_NAMED)}.`]
          : []),
        ...(old.length > 0
          ? [
              `${named(old, MAX_FILES_NAMED)}, which the paper shows, ${old.length === 1 ? 'was' : 'were'} NOT made anew: the person still sees the old picture. Another step makes it from what this run wrote: look for a build script, Makefile or README beside these files (search_paper for their names and endings), and ask for that run now, before you finish.`,
            ]
          : []),
        ended.output.startAndEnd(TOLD_CHARS)
          ? `What it printed:\n${ended.output.startAndEnd(TOLD_CHARS)}`
          : 'It printed nothing.',
      ].join('\n');
      return { text: hidePaths(forModel), done: 'Ran it', failed: !worked };
    } catch (error) {
      agreed.end('failed', hidePaths(errorMessage(error)));
      throw error;
    } finally {
      stopListening();
      putBack();
      kept?.dispose();
    }
  }

  /** Accept what the person just saw, if it still is what they saw. */
  function acceptChanges(
    changes: readonly ScriptChange[],
    command: string,
    allowed: AgentAlways | undefined,
  ): void {
    const state = readCurrentState(root);
    const waiting = changes.filter(({ id, diff }) => {
      const revision = state.revisions.get(id);
      if (revision?.status === 'accepted') return false;
      if (revision?.status !== 'pending' || formatRevisionDiff(root, revision) !== diff) {
        throw new ToolProblem(
          `Not run: ${id} was ${revision?.status === 'rejected' ? 'rejected' : 'changed'} meanwhile.`,
        );
      }
      return true;
    });
    if (waiting.length === 0) return;
    acceptRevisions(
      root,
      allowed
        ? {
            kind: 'agent',
            name: AGENT_NAME,
            onBehalfOf: options.personName(),
            instruction: RUN_EVERYTHING,
          }
        : { kind: 'human', name: options.personName() },
      waiting.map(({ id }) => id),
      { reason: `Accepted to run ${short(command, 200)}` },
    );
  }

  function runInShell(
    command: string,
    folder: string,
    agreed: Agreed,
    putBack: () => void,
  ): Promise<{ code: number | null; how: string; seconds: number; output: CommandOutput }> {
    const platform = currentPlatform();
    // Python keeps its output to itself until it ends, and opens plots in windows.
    const env: NodeJS.ProcessEnv = { MPLBACKEND: 'Agg', ...options.env, PYTHONUNBUFFERED: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const started = Date.now();
    const output = new CommandOutput();
    return new Promise((resolve, reject) => {
      const child = platform.startCommand(command, {
        cwd: fromProjectRel(root, folder),
        env,
      });
      let showing: ReturnType<typeof setTimeout> | undefined;
      const show = () => {
        showing = undefined;
        agreed.output(hidePaths(output.end(SHOWN_CHARS)));
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', (chunk: string) => {
          output.add(chunk);
          showing ??= setTimeout(show, SHOW_EVERY_MS);
        });
      }
      const stop = () => {
        const closing = agreed.stopped.reason === CLOSING;
        platform.endCommand(child, closing);
        if (closing) putBack();
      };
      if (agreed.stopped.aborted) stop();
      else agreed.stopped.addEventListener('abort', stop, { once: true });

      const end = (finish: () => void) => {
        agreed.stopped.removeEventListener('abort', stop);
        clearTimeout(showing);
        finish();
      };
      child.on('error', (error) => end(() => reject(error)));
      child.on('exit', (code, signal) => {
        const finish = () =>
          end(() => {
            show();
            const how = signal ? `ended by ${signal}` : `exit code ${code}`;
            resolve({ code, how, seconds: (Date.now() - started) / 1000, output });
          });
        const late = setTimeout(() => {
          platform.endCommand(child);
          finish();
        }, WAIT_FOR_OUTPUT_MS);
        child.on('close', () => {
          clearTimeout(late);
          finish();
        });
      });
    });
  }

  /**
   * What was made of the paper's files, as one batch of suggestions, and which files were left out:
   * because their letters would be damaged, with why, or as only their byte-order mark is different.
   */
  function suggestMade(
    changed: readonly ChangedFile[],
    { command, why, commentIds }: { command: string; why: string; commentIds: string[] },
  ): { suggested: Suggested[]; refused: { file: string; why: string }[]; onlyMarks: string[] } {
    const waiting: Suggested[] = [];
    const refused: { file: string; why: string }[] = [];
    const onlyMarks: string[] = [];
    const made = changed.flatMap(({ file, before, now }) => {
      if (now === undefined || isSamePicture(before, now)) return [];
      const id = waitingAlready(file, before, now, commentIds);
      if (id) {
        waiting.push({ file, id, insteadOf: [], whole: !isFigure(file) });
        return [];
      }
      try {
        const change = changeMade(file, before, now);
        if (!change) onlyMarks.push(file);
        return change ? [{ file, change }] : [];
      } catch (error) {
        refused.push({ file, why: errorMessage(error) });
        return [];
      }
    });
    if (made.length === 0) return { suggested: waiting, refused, onlyMarks };
    const author = { kind: 'agent', name: AGENT_NAME } as const;
    const proposal: ProposeRevisionsInput = {
      batchName: short(why, 80),
      origin: 'agent_structured',
      agentName: AGENT_NAME,
      revisions: made.map(({ change }) => ({
        commentIds,
        explanation: `${why} (Made by ${short(command, 200)})`,
        ...change,
      })),
    };
    const earlier = ownOnTheSame(
      proposal,
      made.map(({ file }) => file),
    );
    const { revisions } =
      earlier.length > 0
        ? supersedeRevisions(
            root,
            author,
            earlier.map(({ id }) => id),
            proposal,
          )
        : proposeRevisions(root, author, proposal);
    const suggested = made.map(({ file, change }, index) => ({
      file,
      id: revisions[index]!.revisionId,
      insteadOf: earlier.filter((own) => own.files.includes(file)).map(({ id }) => id),
      whole: change.assetOps !== undefined && !isFigure(file),
    }));
    return { suggested: [...suggested, ...waiting], refused, onlyMarks };
  }

  /**
   * One file's change as a suggestion gives it, or nothing when only its byte-order mark is
   * different. Throws, in words, when it would damage the file's letters.
   */
  function changeMade(file: string, before: string, now: string): MadeChange | undefined {
    const [old, bytes] = [fs.readFileSync(before), fs.readFileSync(now)];
    const [was, is] = [decodePaperText(old), decodePaperText(bytes)];
    const ofPaper = fileKind(file) === 'paper';
    if (ofPaper) assertUtf8Files(root, [file]);
    if (ofPaper && !is.exact) {
      throw new ToolProblem(
        `The command saved ${file} as something other than UTF-8, so its accented letters cannot be read. ${notToBeConverted([file]) ?? 'A command that writes a file of the paper has to write UTF-8.'}`,
      );
    }
    const isText = was.exact && is.exact && !isFigure(file);
    if (isText && was.text === is.text) return undefined;
    if (isText && (ofPaper || Math.max(old.length, bytes.length) <= MAX_SHOWN_AS_TEXT)) {
      // The paper's own words always line by line: comments and other suggestions hold on to them.
      const change = {
        sourceOps: buildDiffSourceOps(was.text, is.text, file, { inTime: !ofPaper }),
      };
      assertLettersKept(root, [change]);
      return change;
    }
    // Looked at before it is staged: a file refused leaves nothing behind, nor holds back others.
    assertWholeFileFits(root, { file, before: old, after: bytes });
    if (isText) fs.writeFileSync(now, encodePaperText(is.text, was.marked));
    return { assetOps: [stageAsset(root, now, file, 'replace_asset', sha256(old))] };
  }

  /**
   * An agent's suggestion of this very picture, for the same comments: it stays (KF D103), also
   * where the agent on another computer made it; not one made in the place of an older picture,
   * which can only be accepted with a question (KF D158).
   */
  function waitingAlready(
    file: string,
    before: string,
    now: string,
    commentIds: readonly string[],
  ): string | undefined {
    const state = readCurrentState(root);
    const [replaced, digest] = [before, now].map((each) => sha256(fs.readFileSync(each)));
    return [...state.revisions.values()].find(
      (revision) =>
        revision.status === 'pending' &&
        state.batches.get(revision.batchId)?.provenance.author === AGENT_NAME &&
        commentIds.every((id) => revision.commentIds.includes(id)) &&
        revision.sourceOps.length === 0 &&
        revision.assetOps.length === 1 &&
        toPosix(revision.assetOps[0]!.targetRelPath) === file &&
        (revision.assetOps[0]!.replacesSha256 ?? replaced) === replaced &&
        revision.assetOps[0]!.sha256 === digest,
    )?.revisionId;
  }

  /** The agent's own suggestions, made on this computer, still waiting for the same pictures or words. */
  function ownOnTheSame(
    proposal: ProposeRevisionsInput,
    files: readonly string[],
  ): { id: string; files: string[] }[] {
    const state = readCurrentState(root);
    const ops = proposal.revisions.flatMap((revision) => revision.sourceOps ?? []);
    const agent = { kind: 'agent', name: AGENT_NAME } as const;
    const own = writerHere(root, state, agent);
    const overlapping = new Set(ownSuggestionsOn(root, state, agent, ops));
    return [...state.revisions.values()]
      .filter(
        (revision) =>
          overlapping.has(revision.revisionId) ||
          (revision.status === 'pending' &&
            isSameWriter(batchWriter(state.batches.get(revision.batchId)), own) &&
            revision.assetOps.some((op) => files.includes(toPosix(op.targetRelPath)))),
      )
      .map((revision) => ({ id: revision.revisionId, files: filesOf(revision) }));
  }
}

interface Suggested {
  file: string;
  id: string;
  insteadOf: string[];
  /** A text or a table as a whole file, not as its changed words. */
  whole: boolean;
}

type MadeChange = Pick<ProposeRevisionsInput['revisions'][number], 'sourceOps' | 'assetOps'>;

/**
 * Which permissions given before are enough for a run. A change to a script is looked at, unless
 * the person allowed everything and the paper lets an agent accept on their behalf.
 */
function standingYes(root: string, changes: readonly ScriptChange[]): AgentAlways[] {
  if (changes.length === 0) return ['similar', 'everything'];
  return reviewSettings(root).delegatedDecisions === 'off' ? [] : ['everything'];
}

/** A suggestion that is to be accepted with a command, as the person is shown it. */
interface ScriptChange {
  id: string;
  files: string[];
  diff: string;
}

function scriptChanges(root: string, ids: readonly string[]): ScriptChange[] {
  if (ids.length === 0) return [];
  const state = readCurrentState(root);
  for (const id of ids) {
    if (!state.revisions.has(id)) throw new ToolProblem(`There is no suggestion ${id}.`);
  }
  const revisions = new Map(revisionsToAccept(state, ids).map((rev) => [rev.revisionId, rev]));
  return [...revisions.values()]
    .filter((revision) => revision.status !== 'accepted')
    .map((revision) => {
      const id = revision.revisionId;
      const files = filesOf(revision);
      if (revision.status !== 'pending') {
        throw new ToolProblem(`${id} is ${revision.status}, so it cannot be accepted.`);
      }
      const ofPaper = files.filter(
        (file) =>
          fileKind(file) === 'paper' || revision.assetOps.some((op) => op.targetRelPath === file),
      );
      if (ofPaper.length > 0 && revisions.size > 1) {
        throw new ToolProblem(
          `${id} changes ${ofPaper.join(', ')}, which the person decides on in Review, and ${[...revisions.keys()].join(', ')} can only be accepted together. Suggest the same edits again with suggest_edits and replaces: ${JSON.stringify([...revisions.keys()])}, the one to the script without a group, then ask for this run with the script’s new suggestion.`,
        );
      }
      if (ofPaper.length > 0) {
        throw new ToolProblem(
          `${id} changes ${ofPaper.join(', ')}, which the person decides on in Review. Only suggestions to scripts and data can be accepted with a command.`,
        );
      }
      return { id, files, diff: formatRevisionDiff(root, revision) };
    });
}

const filesOf = (revision: Revision): string[] => [
  ...new Set([
    ...revision.sourceOps.map((op) => toPosix(op.relPath)),
    ...revision.assetOps.map((op) => toPosix(op.targetRelPath)),
  ]),
];

const isThere = (root: string, file: string): boolean =>
  fs.lstatSync(fromProjectRel(root, file), { throwIfNoEntry: false }) !== undefined;

/** How many accepted suggestions there are for each file. */
function acceptedFiles(root: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const revision of readCurrentState(root).revisions.values()) {
    if (revision.status !== 'accepted') continue;
    for (const file of filesOf(revision)) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}

function commandOf(args: Record<string, unknown>): string {
  const command = requiredText(args, 'command').trim();
  if (command.length > MAX_COMMAND_CHARS) {
    throw new ToolProblem(
      'This command is too long for the person to check. Put it in a script, suggest the script with suggest_edits, and run that.',
    );
  }
  // What the person reads has to be what runs.
  if (/[^\P{C}\n\t]/u.test(command)) {
    throw new ToolProblem('The command has characters in it that cannot be seen.');
  }
  if (/(^|[\s;&|(`/])palimtex(\s|$)/.test(command)) {
    throw new ToolProblem('palimtex is not run this way: use your other tools for the review.');
  }
  return command;
}

/** A folder of the project, `` for its top. */
function folderOf(root: string, given: unknown): string {
  const folder = typeof given === 'string' ? given.trim() : '';
  const absFolder = path.resolve(root, folder);
  let real: string;
  try {
    real = fs.realpathSync(absFolder);
    if (!fs.statSync(real).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new ToolProblem(`There is no folder ${folder}.`);
  }
  if (!isContained(fs.realpathSync(root), real)) {
    throw new ToolProblem(`${folder} is not a folder of the project.`);
  }
  return toPosix(path.relative(root, absFolder));
}

const idsOf = (given: unknown): string[] =>
  Array.isArray(given) ? [...new Set(given.map(String))] : [];

const named = (files: readonly string[], most: number): string =>
  files.length > most
    ? `${files.slice(0, most).join(', ')} and ${files.length - most} more`
    : files.join(', ');
