import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_NOTES,
  MAX_NOTE_LENGTH,
  addPaperNotes,
  importPaperNotes,
  initProject,
  readPaperInstructions,
  readPaperNotes,
  removePaperNote,
  savePaperNote,
  updatePaperNote,
  writePaperInstructions,
} from '../src/index.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-notes-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const person = { kind: 'human', name: 'Ana' } as const;
const agent = { kind: 'agent', name: 'PalimTeX agent' } as const;
let count = 0;
let paper: string;

function newPaper(): string {
  const folder = path.join(temp, `paper-${++count}`);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'main.tex'), '\\documentclass{article}\n');
  initProject(folder, { rootTex: 'main.tex' });
  return folder;
}

beforeEach(() => {
  paper = newPaper();
});

describe('a paper’s memory', () => {
  it('keeps notes with the paper: who saved them, in order, through a moved folder', () => {
    expect(readPaperNotes(paper)).toEqual([]);
    savePaperNote(paper, { text: 'American spelling', savedBy: person });
    savePaperNote(paper, { text: '  Section 3 is\n frozen ', savedBy: agent });
    const moved = path.join(temp, 'moved');
    fs.renameSync(paper, moved);
    expect(readPaperNotes(moved).map((note) => [note.text, note.savedBy.kind])).toEqual([
      ['American spelling', 'human'],
      ['Section 3 is frozen', 'agent'],
    ]);
  });

  it('saves the same thing once, whatever its case', () => {
    const first = savePaperNote(paper, { text: 'American spelling', savedBy: person });
    const again = savePaperNote(paper, { text: 'american Spelling', savedBy: agent });
    expect(again).toEqual({ note: first.note, added: false });
    expect(readPaperNotes(paper)).toHaveLength(1);
  });

  it('changes and forgets notes; forgetting one twice is fine', () => {
    const { note } = savePaperNote(paper, { text: 'Eight pages', savedBy: person });
    expect(updatePaperNote(paper, note.id, 'Nine pages').text).toBe('Nine pages');
    removePaperNote(paper, note.id);
    removePaperNote(paper, note.id);
    expect(readPaperNotes(paper)).toEqual([]);
    expect(() => updatePaperNote(paper, note.id, 'Ten')).toThrow('no longer there');
  });

  it('refuses an empty note, one as long as a document, and more than fit in every prompt', () => {
    expect(() => savePaperNote(paper, { text: ' \n ', savedBy: person })).toThrow('nothing');
    const long = 'x'.repeat(MAX_NOTE_LENGTH + 1);
    expect(() => savePaperNote(paper, { text: long, savedBy: agent })).toThrow('at most');
    const notes = Array.from({ length: MAX_NOTES }, (_, i) => ({
      id: `n${i}`,
      text: `Note ${i}`,
      savedAt: '2026-01-01T00:00:00.000Z',
      savedBy: person,
    }));
    fs.mkdirSync(path.join(paper, 'palimtex', 'agent'));
    fs.writeFileSync(
      path.join(paper, 'palimtex', 'agent', 'memory.json'),
      JSON.stringify({ version: 1, notes }),
    );
    expect(() => savePaperNote(paper, { text: 'One more', savedBy: person })).toThrow(
      'already has',
    );
  });

  it('never replaces a memory file it cannot read', () => {
    const file = path.join(paper, 'palimtex', 'agent', 'memory.json');
    fs.mkdirSync(path.dirname(file));
    for (const broken of ['{ "version": 1, "notes": [', '{ "version": 2, "notes": [] }', '[]']) {
      fs.writeFileSync(file, broken);
      expect(() => savePaperNote(paper, { text: 'New', savedBy: person })).toThrow('memory.json');
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    }
  });

  it('copies chosen notes from another paper, which stays as it was', () => {
    const other = newPaper();
    const a = savePaperNote(other, { text: 'American spelling', savedBy: person }).note;
    const b = savePaperNote(other, {
      text: 'Say “participants”, not “subjects”',
      savedBy: agent,
    }).note;
    savePaperNote(other, { text: 'Eight pages', savedBy: person });
    const before = fs.readFileSync(path.join(other, 'palimtex', 'agent', 'memory.json'), 'utf8');
    savePaperNote(paper, { text: 'american spelling', savedBy: person });

    const result = importPaperNotes(paper, other, [a.id, b.id, 'gone'], 'Earlier paper');
    expect(result.alreadyHere).toBe(1);
    expect(result.added.map((note) => [note.text, note.from, note.savedBy.kind])).toEqual([
      ['Say “participants”, not “subjects”', 'Earlier paper', 'agent'],
    ]);
    expect(readPaperNotes(paper).map((note) => note.text)).not.toContain('Eight pages');
    expect(readPaperNotes(paper).at(-1)?.id).not.toBe(b.id);
    expect(fs.readFileSync(path.join(other, 'palimtex', 'agent', 'memory.json'), 'utf8')).toBe(
      before,
    );
  });
});

describe('notes kept elsewhere (KF-D68)', () => {
  it('are added all or none, the ones already here skipped', () => {
    savePaperNote(paper, { text: 'American spelling', savedBy: person });
    const result = addPaperNotes(paper, [
      { text: 'american  spelling', savedBy: agent },
      { text: 'Eight pages', savedBy: person, from: 'Earlier paper' },
    ]);
    expect(result.alreadyHere).toBe(1);
    expect(result.added).toMatchObject([{ text: 'Eight pages', from: 'Earlier paper' }]);
    const many = Array.from({ length: MAX_NOTES }, (_, i) => ({
      text: `Note ${i}`,
      savedBy: person,
    }));
    expect(() => addPaperNotes(paper, many)).toThrow('already has');
    expect(readPaperNotes(paper).map((note) => note.text)).toEqual([
      'American spelling',
      'Eight pages',
    ]);
  });
});

describe('a paper’s instructions', () => {
  it('are kept as a plain file, and emptying them takes it away', () => {
    const file = path.join(paper, 'palimtex', 'agent', 'instructions.md');
    expect(readPaperInstructions(paper)).toBe('');
    writePaperInstructions(paper, '\nKeep my voice.\n\nAsk before cutting.\n');
    expect(fs.readFileSync(file, 'utf8')).toBe('Keep my voice.\n\nAsk before cutting.\n');
    expect(readPaperInstructions(paper)).toBe('Keep my voice.\n\nAsk before cutting.');
    writePaperInstructions(paper, '  ');
    expect(fs.existsSync(file)).toBe(false);
    writePaperInstructions(paper, '');
  });

  it('refuses a whole document', () => {
    expect(() => writePaperInstructions(paper, 'x'.repeat(20_001))).toThrow('at most 20,000');
  });
});
