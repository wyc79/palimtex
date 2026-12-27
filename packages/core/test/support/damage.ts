import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Ways a file or folder cannot be read for a moment, as on a synced or mounted drive. Each takes
 * the real one away, puts something in its place, and gives back what undoes both: what was there
 * is as it was, whatever was written over it goes, and what is new in a folder stays.
 */
type Damage = (target: string) => () => void;

function replace(target: string, put: (original: string) => void): () => void {
  fs.lstatSync(target); // Fails for one that another damage took away.
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-away-'));
  const original = path.join(keep, 'original');
  try {
    fs.renameSync(target, original);
  } catch (error) {
    fs.rmSync(keep, { recursive: true });
    throw error;
  }
  const undo = () => {
    // Also where the folder it was in is gone by now, as a sync client does.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    keepWhatIsNew(target, original);
    clear(target);
    fs.renameSync(original, target);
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

/** What was put into the folder meanwhile and it did not have stays, as in a synced one. */
function keepWhatIsNew(from: string, to: string): void {
  const isFolder = (at: string) => fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory();
  if (!isFolder(from) || !isFolder(to)) return;
  fs.chmodSync(from, 0o755);
  for (const name of fs.readdirSync(from)) {
    const [source, target] = [path.join(from, name), path.join(to, name)];
    if (fs.lstatSync(target, { throwIfNoEntry: false })) keepWhatIsNew(source, target);
    else fs.renameSync(source, target);
  }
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

/** Other rules for what to keep, as 0.1 or a person with an editor sets them: in the file alone. */
export function setRulesInFile(root: string, rules: object): void {
  const file = path.join(root, 'palimtex', 'config.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as { retention: object };
  const retention = { ...settings.retention, ...rules };
  fs.writeFileSync(file, `${JSON.stringify({ ...settings, retention }, null, 2)}\n`);
}

/** The project as the released 0.1.2 leaves it: without the notes that later versions keep. */
export function asMadeEarlier(root: string): void {
  const palimtex = path.join(root, 'palimtex');
  for (const name of ['cleanup-memory.json', 'open-pdfs.json']) {
    fs.rmSync(path.join(palimtex, 'state', name), { force: true });
  }
  for (const folder of ['snapshots', 'build']) {
    fs.rmSync(path.join(palimtex, folder, '.cleanup-memory'), { force: true });
  }
  const snapshots = path.join(palimtex, 'snapshots');
  if (!fs.existsSync(snapshots)) return;
  for (const version of fs.readdirSync(snapshots).filter((name) => name.startsWith('SRC-'))) {
    for (const file of fs.readdirSync(path.join(snapshots, version))) {
      const target = path.join(snapshots, version, file);
      if (file !== 'manifest.json') fs.rmSync(target);
      else {
        const { day, awaitsRecord, ...manifest } = JSON.parse(
          fs.readFileSync(target, 'utf8'),
        ) as Record<string, unknown>;
        if (day ?? awaitsRecord) {
          // A test records days gone by today; made then, it was stored then.
          const { savedAt: createdAt } = (day ?? {}) as { savedAt?: string };
          const text = JSON.stringify(
            { ...manifest, ...(createdAt ? { createdAt } : {}) },
            null,
            2,
          );
          fs.writeFileSync(target, `${text}\n`);
        }
      }
    }
  }
}
