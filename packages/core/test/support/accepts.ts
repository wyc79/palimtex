/** For the tests of an accept that was cut off (also the CLI's): one stopped between two files. */
import * as path from 'node:path';
import { acceptsHere, noteAcceptWrites } from '../../src/transactions/accepts-here.js';
import { writeFileAtomicSync } from '../../src/util/atomic-file.js';

/** Puts `bytes` in a file as the accept that was stopped last would have, had it come that far. */
export function writeAsAccept(dir: string, rel: string, bytes: string | Uint8Array): void {
  const accept = acceptsHere(dir).at(-1);
  if (!accept || accept.ended) throw new Error('No accept was stopped here.');
  writeFileAtomicSync(path.join(dir, rel), bytes, (written) =>
    noteAcceptWrites(dir, accept, rel, written),
  );
}
