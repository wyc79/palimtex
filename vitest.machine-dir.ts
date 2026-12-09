import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll } from 'vitest';

/**
 * Gives each test file its own folder for the records PalimTeX keeps on this computer of PDFs it
 * does not track (`PALIMTEX_MACHINE_DIR`, KF D47, D48), so no test, nor a CLI it starts, writes
 * into the person's own Application Support (or AppData, or ~/.local/share) folder.
 */
const machineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-machine-'));
process.env.PALIMTEX_MACHINE_DIR = machineDir;

afterAll(() => {
  fs.rmSync(machineDir, { recursive: true, force: true });
});
