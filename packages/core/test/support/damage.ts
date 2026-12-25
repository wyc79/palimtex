import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Ways a file or folder cannot be read for a moment, as on a synced or mounted drive. Each takes
 * the real one away, puts something in its place, and gives back what undoes both (whatever was
 * written there meanwhile goes).
 */
type Damage = (target: string) => () => void;

function replace(target: string, put: (original: string) => void): () => void {
  fs.lstatSync(target); // Fails for one that another damage took away.
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-away-'));
  const original = path.join(keep, 'original');
  fs.renameSync(target, original);
  const undo = () => {
    // With the folder it was in gone, nothing kept it: it goes too.
    if (fs.existsSync(path.dirname(target))) {
      clear(target);
      fs.renameSync(original, target);
    }
    fs.rmSync(keep, { recursive: true, force: true });
  };
  try {
    put(original);
  } catch (error) {
    // Not damaged so (a folder with something unreadable in it cannot be copied).
    undo();
    throw error;
  }
  return undo;
}

function clear(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) fs.unlinkSync(target);
  else if (stat) {
    fs.chmodSync(target, 0o755);
    fs.rmSync(target, { recursive: true });
  }
}

/** Another content in a file's place. */
export const rewrite = (target: string, change: (data: Buffer) => Buffer): (() => void) =>
  replace(target, (original) => fs.writeFileSync(target, change(fs.readFileSync(original))));

const notThere: Damage = (target) => replace(target, () => undefined);
const deadLink: Damage = (target) =>
  replace(target, () => fs.symlinkSync(path.join(path.dirname(target), 'nowhere'), target));
const withoutPermission: Damage = (target) =>
  replace(target, (original) => {
    fs.cpSync(original, target, { recursive: true });
    fs.chmodSync(target, 0o000);
  });

export const FILE_DAMAGE = {
  'not there': notThere,
  'without permission': withoutPermission,
  'a folder in its place': (target) => replace(target, () => fs.mkdirSync(target)),
  'a dead link': deadLink,
  'cut short': (target) => rewrite(target, (data) => data.subarray(0, data.length >> 1)),
  empty: (target) => rewrite(target, () => Buffer.alloc(0)),
  'no record at all': (target) => rewrite(target, () => Buffer.from('not what it was\n')),
  'of something else': (target) => rewrite(target, () => Buffer.from('{"files":[]}\n')),
} satisfies Record<string, Damage>;

export const FOLDER_DAMAGE = {
  'not there': notThere,
  'without permission': withoutPermission,
  emptied: (target) => replace(target, () => fs.mkdirSync(target)),
  'a file in its place': (target) => replace(target, () => fs.writeFileSync(target, 'a file')),
  'a dead link': deadLink,
} satisfies Record<string, Damage>;
