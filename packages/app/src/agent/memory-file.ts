/**
 * The file that takes the person's instructions and a paper's notes to another computer (KF-D68):
 * written by one PalimTeX, read by another. It holds what the person chose and the paper's title;
 * never a key, a name or a path. Nothing here opens or writes a file.
 */
import {
  MAX_NOTES,
  MAX_NOTE_LENGTH,
  errorMessage,
  instructionsText,
  type PaperNote,
} from '@palimtex/core';
import { INSTRUCTIONS_FOR, type AgentInstructionsFor } from '../shared/agent.js';

const KIND = 'agent-instructions';
const VERSION = 1;
/** More than any such file can hold. */
export const MAX_MEMORY_FILE_BYTES = 2_000_000;

const NOT_ONE = 'This is not a file of agent instructions saved by PalimTeX.';
const DAMAGED = 'This file of agent instructions is damaged. Save it again on the other computer.';

export interface MemoryFile {
  title: string;
  savedAt: string;
  instructions: Partial<Record<AgentInstructionsFor, string>>;
  notes: { text: string; by: 'you' | 'agent'; from?: string }[];
}

export function memoryFileText(
  title: string,
  instructions: MemoryFile['instructions'],
  notes: readonly PaperNote[],
): string {
  const file = {
    palimtex: KIND,
    version: VERSION,
    title,
    savedAt: new Date().toISOString(),
    instructions,
    notes: notes.map(({ text, savedBy, from }) => ({
      text,
      by: savedBy?.kind === 'agent' ? 'agent' : 'you',
      ...(from ? { from } : {}),
    })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What such a file holds; an error in plain words when it is another file or a damaged one. */
export function parseMemoryFile(text: string): MemoryFile {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new Error(NOT_ONE);
  }
  if (!isRecord(file) || file.palimtex !== KIND) throw new Error(NOT_ONE);
  if (typeof file.version === 'number' && file.version > VERSION) {
    throw new Error('This file was saved by a newer PalimTeX. Update PalimTeX here first.');
  }
  const { title, savedAt, instructions, notes } = file;
  if (!isRecord(instructions) || !Array.isArray(notes)) throw new Error(DAMAGED);
  const kept: MemoryFile = {
    title: typeof title === 'string' ? title : '',
    savedAt: typeof savedAt === 'string' ? savedAt : '',
    instructions: {},
    notes: [],
  };
  for (const where of INSTRUCTIONS_FOR) {
    const given = instructions[where];
    if (given === undefined) continue;
    if (typeof given !== 'string') throw new Error(DAMAGED);
    try {
      const instructions = instructionsText(given);
      if (instructions) kept.instructions[where] = instructions;
    } catch (error) {
      throw new Error(`Nothing in this file can be loaded. ${errorMessage(error)}`);
    }
  }
  if (notes.length > MAX_NOTES) throw new Error(DAMAGED);
  for (const note of notes as unknown[]) {
    const said = isRecord(note) && typeof note.text === 'string' ? note.text.trim() : '';
    if (!isRecord(note) || !said || said.length > MAX_NOTE_LENGTH) throw new Error(DAMAGED);
    kept.notes.push({
      text: said,
      by: note.by === 'agent' ? 'agent' : 'you',
      ...(typeof note.from === 'string' ? { from: note.from } : {}),
    });
  }
  return kept;
}
