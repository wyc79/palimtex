/**
 * What a paper's agents are told besides the review itself: the person's instructions for this
 * paper, and its memory: short notes ("American spelling", "Section 3 is frozen") the person or
 * an agent saved. Kept in `palimtex/agent/`, so they move with the paper's folder and every agent
 * on it reads the same ones. Data only: nothing here talks to an agent.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withLockFile } from '../events/index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { errorMessage } from '../util/format.js';

/** The project-relative folder of both files. */
export const AGENT_NOTES_DIR = 'palimtex/agent';

/** A note longer than this is a document, not a note. */
export const MAX_NOTE_LENGTH = 500;
/** Every note is part of every prompt. */
export const MAX_NOTES = 100;
export const MAX_INSTRUCTIONS_LENGTH = 20_000;

/** One thing to remember about a paper. */
export interface PaperNote {
  id: string;
  text: string;
  savedAt: string;
  savedBy: { kind: 'human' | 'agent'; name: string };
  /** The paper it was imported from, by name. */
  from?: string;
}

export class AgentNotesError extends Error {
  constructor(
    readonly code:
      | 'NOTE_EMPTY'
      | 'NOTE_TOO_LONG'
      | 'TOO_MANY_NOTES'
      | 'NOTE_NOT_FOUND'
      | 'NOTES_UNREADABLE'
      | 'INSTRUCTIONS_TOO_LONG',
    message: string,
  ) {
    super(message);
    this.name = 'AgentNotesError';
  }
}

interface NotesFile {
  version: 1;
  notes: PaperNote[];
}

const notesFile = (root: string) => path.join(root, AGENT_NOTES_DIR, 'memory.json');
const instructionsFile = (root: string) => path.join(root, AGENT_NOTES_DIR, 'instructions.md');

function isNote(value: unknown): value is PaperNote {
  const note = value as PaperNote | null;
  return (
    typeof note === 'object' &&
    note !== null &&
    typeof note.id === 'string' &&
    typeof note.text === 'string'
  );
}

/**
 * The paper's notes, oldest first; none when it has no memory yet. A file that cannot be read as
 * notes is an error, so saving one never replaces a file somebody can still repair.
 */
export function readPaperNotes(root: string): PaperNote[] {
  let text: string;
  try {
    text = fs.readFileSync(notesFile(root), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AgentNotesError(
      'NOTES_UNREADABLE',
      `Cannot read memory.json: ${errorMessage(error)}`,
    );
  }
  let parsed: Partial<NotesFile> | null;
  try {
    parsed = JSON.parse(text) as Partial<NotesFile> | null;
  } catch (error) {
    throw new AgentNotesError(
      'NOTES_UNREADABLE',
      `${AGENT_NOTES_DIR}/memory.json is not valid JSON: ${errorMessage(error)}`,
    );
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.notes)) {
    throw new AgentNotesError(
      'NOTES_UNREADABLE',
      `${AGENT_NOTES_DIR}/memory.json is not a list of notes this version knows.`,
    );
  }
  return parsed.notes.filter(isNote);
}

/** A note is one line: what it says, without the spacing it was typed with. */
function noteText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) throw new AgentNotesError('NOTE_EMPTY', 'There is nothing to remember.');
  if (line.length > MAX_NOTE_LENGTH) {
    throw new AgentNotesError(
      'NOTE_TOO_LONG',
      `A note is at most ${MAX_NOTE_LENGTH} characters; this one has ${line.length}.`,
    );
  }
  return line;
}

/** Whether two notes say the same, whatever their case or spacing. */
export function isSameNote(a: string, b: string): boolean {
  const plain = (text: string) => text.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  return plain(a) === plain(b);
}

/** Change the notes with no other PalimTeX process changing them meanwhile. */
function changeNotes<T>(root: string, change: (notes: PaperNote[]) => T): T {
  return withLockFile(
    path.join(root, 'palimtex', 'state', 'agent-notes.lock'),
    () => {
      const notes = readPaperNotes(root);
      const before = JSON.stringify(notes);
      const result = change(notes);
      if (JSON.stringify(notes) !== before) {
        fs.mkdirSync(path.dirname(notesFile(root)), { recursive: true });
        const file: NotesFile = { version: 1, notes };
        writeFileAtomicSync(notesFile(root), `${JSON.stringify(file, null, 2)}\n`);
      }
      return result;
    },
    { what: 'the agent’s notes of this paper' },
  );
}

type NewNote = Pick<PaperNote, 'text' | 'savedBy' | 'from'>;

function add(notes: PaperNote[], input: NewNote): { note: PaperNote; added: boolean } {
  const text = noteText(input.text);
  const known = notes.find((note) => isSameNote(note.text, text));
  if (known) return { note: known, added: false };
  if (notes.length >= MAX_NOTES) {
    throw new AgentNotesError(
      'TOO_MANY_NOTES',
      `This paper already has ${MAX_NOTES} notes. Delete one that no longer matters first.`,
    );
  }
  const note: PaperNote = {
    id: `note-${randomBytes(5).toString('hex')}`,
    text,
    savedAt: new Date().toISOString(),
    savedBy: input.savedBy,
    ...(input.from ? { from: input.from } : {}),
  };
  notes.push(note);
  return { note, added: true };
}

/** Remember something; one already remembered (in any case) is not saved twice. */
export function savePaperNote(
  root: string,
  input: { text: string; savedBy: PaperNote['savedBy'] },
): { note: PaperNote; added: boolean } {
  return changeNotes(root, (notes) => add(notes, input));
}

/** Change what a note says. */
export function updatePaperNote(root: string, id: string, text: string): PaperNote {
  return changeNotes(root, (notes) => {
    const note = notes.find((candidate) => candidate.id === id);
    if (!note) throw new AgentNotesError('NOTE_NOT_FOUND', 'That note is no longer there.');
    note.text = noteText(text);
    return note;
  });
}

/** Forget a note; one already gone is fine. */
export function removePaperNote(root: string, id: string): void {
  changeNotes(root, (notes) => {
    const at = notes.findIndex((note) => note.id === id);
    if (at >= 0) notes.splice(at, 1);
  });
}

/** Add notes kept elsewhere, all of them or none; those this paper already has are skipped. */
export function addPaperNotes(
  root: string,
  inputs: readonly NewNote[],
): { added: PaperNote[]; alreadyHere: number } {
  return changeNotes(root, (notes) => {
    const results = inputs.map((input) => add(notes, input));
    const added = results.filter((result) => result.added).map((result) => result.note);
    return { added, alreadyHere: results.length - added.length };
  });
}

/**
 * Copy notes from another paper, which is only read. Those this paper already has are skipped.
 * `fromName` is the other paper as the person knows it, kept with each note.
 */
export function importPaperNotes(
  root: string,
  fromRoot: string,
  ids: readonly string[],
  fromName: string,
): { added: PaperNote[]; alreadyHere: number } {
  const wanted = new Set(ids);
  const others = readPaperNotes(fromRoot).filter((note) => wanted.has(note.id));
  return addPaperNotes(
    root,
    others.map(({ text, savedBy }) => ({ text, savedBy, from: fromName })),
  );
}

/**
 * The notes of an inner folder merged into this paper, as they were saved (by whom, and when).
 * Those this paper already has are skipped; none is left out for being one too many.
 */
export function takeInPaperNotes(root: string, notes: readonly PaperNote[], folder: string): void {
  changeNotes(root, (mine) => {
    const known = new Set(mine.map((note) => note.id));
    for (const note of notes) {
      if (known.has(note.id) || mine.some((item) => isSameNote(item.text, note.text))) continue;
      mine.push({ ...note, from: note.from ?? folder });
    }
  });
}

/** The instructions of an inner folder merged into this paper, after its own, saying whose. */
export function takeInPaperInstructions(root: string, text: string, folder: string): void {
  const mine = readPaperInstructions(root);
  if (!text || mine.includes(text)) return;
  fs.mkdirSync(path.dirname(instructionsFile(root)), { recursive: true });
  const theirs = `For ${folder}/:\n${text}`;
  writeFileAtomicSync(instructionsFile(root), `${mine ? `${mine}\n\n` : ''}${theirs}\n`);
}

/** Instructions as they are kept, wherever that is; every message carries them, so not too long. */
export function instructionsText(text: string): string {
  const instructions = text.trim();
  if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
    throw new AgentNotesError(
      'INSTRUCTIONS_TOO_LONG',
      `Instructions are at most ${MAX_INSTRUCTIONS_LENGTH.toLocaleString('en-US')} characters; these have ${instructions.length.toLocaleString('en-US')}.`,
    );
  }
  return instructions;
}

/** The person's instructions for agents on this paper; empty when there are none. */
export function readPaperInstructions(root: string): string {
  try {
    return fs.readFileSync(instructionsFile(root), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** Keep the person's instructions for this paper; empty ones take the file away. */
export function writePaperInstructions(root: string, text: string): void {
  const instructions = instructionsText(text);
  if (!instructions) {
    fs.rmSync(instructionsFile(root), { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(instructionsFile(root)), { recursive: true });
  writeFileAtomicSync(instructionsFile(root), `${instructions}\n`);
}
