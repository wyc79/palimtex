import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { makePng } from '../../core/test/support/images.js';
import { messagePictures } from '../src/agent/message-pictures.js';
import { hostEnvironment } from '../src/main/host-environment.js';
import { FileMemento } from '../src/host/vscode/memento.js';
import { appDataFolder, withPathEntries } from '../src/platform/index.js';
import { parseEnvOutput } from '../src/platform/posix.js';

vi.mock('electron', () => ({ protocol: {} }));

const { mayLookAt, pictureToLookAt, pictureToShow, thumbnailSize } =
  await import('../src/main/thumbnails.js');
const { injectIntoHead, isInsideRoot, mimeType } = await import('../src/main/protocols.js');

describe('the extension host', () => {
  it('reads a file while fifteen others, on a drive that does not answer, are still being read', async () => {
    if (process.platform === 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-threads-'));
    const silent = Array.from({ length: 15 }, (_, i) => path.join(dir, `silent-${i}`));
    // Nobody writes to them, so a read of one never ends.
    execFileSync('mkfifo', silent);
    const healthy = path.join(dir, 'main.tex');
    fs.writeFileSync(healthy, 'Invented words.');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs'); const [healthy, ...silent] = process.argv.slice(1);
        for (const file of silent) fs.readFile(file, () => {});
        fs.readFile(healthy, 'utf8', (_error, text) => console.log(text));
        setTimeout(() => console.log('not read'), 5000);`,
        healthy,
        ...silent,
      ],
      { env: hostEnvironment(process.env), stdio: ['ignore', 'pipe', 'inherit'] },
    );
    try {
      const said = await new Promise<string>((resolve) =>
        child.stdout.once('data', (data: Buffer) => resolve(data.toString().trim())),
      );
      expect(said).toBe('Invented words.');
    } finally {
      child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('webview files', () => {
  it('serves only files inside a resource root', () => {
    expect(isInsideRoot('/projects/paper', '/projects/paper/figures/a.png', 'darwin')).toBe(true);
    expect(isInsideRoot('/projects/paper', '/projects/paper', 'darwin')).toBe(true);
    expect(isInsideRoot('/projects/paper', '/projects/paper/../secrets.txt', 'darwin')).toBe(false);
    expect(isInsideRoot('/projects/paper', '/projects/paper-other/a.tex', 'darwin')).toBe(false);
    // Windows paths compare without case, and another drive is outside.
    expect(isInsideRoot('C:\\Papers\\One', 'c:\\papers\\one\\fig.png', 'win32')).toBe(true);
    expect(isInsideRoot('C:\\Papers\\One', 'D:\\Papers\\One\\fig.png', 'win32')).toBe(false);
  });

  it("puts the bootstrap before the page's own CSP", () => {
    const page =
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-x\'"></head><body></body></html>';
    const out = injectIntoHead(page, '<script>BOOT</script>');
    expect(out.indexOf('BOOT')).toBeLessThan(out.indexOf('Content-Security-Policy'));
    expect(injectIntoHead('<p>no head</p>', '<script>BOOT</script>')).toBe(
      '<head><script>BOOT</script></head><p>no head</p>',
    );
    expect(mimeType('/a/worker.mjs')).toContain('javascript');
    expect(mimeType('/a/plot.PDF')).toBe('application/pdf');
  });
});

describe("a figure's thumbnail (KF-D74)", () => {
  const box = { width: 96, height: 72 };
  const figure = (name: string) =>
    fileURLToPath(new URL(`../../../tests/fixtures/design-brief/figures/${name}`, import.meta.url));

  it('keeps the proportions of a picture, whatever they are', async () => {
    // Asked of the system at its own proportions: at any others it cuts the picture.
    expect(await thumbnailSize(figure('kettle-body.png'), box)).toEqual({ width: 36, height: 72 });
    expect(await thumbnailSize(figure('stage-grid.png'), box)).toEqual({ width: 96, height: 32 });
    expect(await thumbnailSize(figure('ref/cup-2.png'), box)).toEqual({ width: 96, height: 58 });
  });

  it('keeps the proportions of a PDF figure, also one saved with compressed objects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-thumbnail-'));
    try {
      for (const useObjectStreams of [false, true]) {
        const pdf = await PDFDocument.create();
        pdf.addPage([200, 400]);
        const file = path.join(dir, `plot-${useObjectStreams}.pdf`);
        fs.writeFileSync(file, await pdf.save({ useObjectStreams }));
        expect(await thumbnailSize(file, box)).toEqual({ width: 36, height: 72 });
      }
      const unknown = path.join(dir, 'drawing.eps');
      fs.writeFileSync(unknown, 'no size here');
      expect(await thumbnailSize(unknown, box)).toEqual(box);
      expect(await thumbnailSize(path.join(dir, 'missing.png'), box)).toEqual(box);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a very long picture still has a line of pixels', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-thumbnail-'));
    try {
      const pdf = await PDFDocument.create();
      pdf.addPage([4000, 10]);
      const file = path.join(dir, 'timeline.pdf');
      fs.writeFileSync(file, await pdf.save());
      expect(await thumbnailSize(file, box)).toEqual({ width: 96, height: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a picture for the agent to look at (KF-D70)', () => {
  const file = fileURLToPath(
    new URL('../../../tests/fixtures/design-brief/figures/stage-grid.png', import.meta.url),
  );
  /** The system drawing a picture, with how large a file that makes. */
  const drawing = (png = 10) => {
    const asked: { width: number; height: number }[] = [];
    return {
      asked,
      draw: (_file: string, size: { width: number; height: number }) => {
        asked.push(size);
        return Promise.resolve({
          isEmpty: () => false,
          toPNG: () => Buffer.alloc(png, 'p'),
          toJPEG: () => Buffer.from('jpeg'),
        });
      },
    };
  };

  it('a small one is handed over as it is, whatever its name says', async () => {
    const { asked, draw } = drawing();
    expect(await pictureToLookAt(file, draw)).toEqual({
      data: fs.readFileSync(file).toString('base64'),
      mimeType: 'image/png',
    });
    expect(asked).toEqual([]);
  });

  it('KF-D75, D76: for the person, a picture is the file itself, and a PDF is drawn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-show-'));
    try {
      const sketch = path.join(dir, 'Oven.SVG');
      fs.writeFileSync(sketch, '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const whole = drawing();
      expect(await pictureToShow(file, whole.draw)).toBe(
        `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`,
      );
      expect(await pictureToShow(sketch, whole.draw)).toBe(
        `data:image/svg+xml;base64,${fs.readFileSync(sketch).toString('base64')}`,
      );
      expect(whole.asked).toEqual([]);
      const pdf = await PDFDocument.create();
      pdf.addPage([400, 200]);
      const plot = path.join(dir, 'plot.pdf');
      fs.writeFileSync(plot, await pdf.save());
      expect(await pictureToShow(plot, drawing().draw)).toBe(
        `data:image/png;base64,${Buffer.alloc(10, 'p').toString('base64')}`,
      );
      expect(
        await pictureToShow(plot, () => Promise.reject(new Error('cannot draw'))),
      ).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a PDF figure is drawn as large as models see, in its own proportions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-look-'));
    try {
      const pdf = await PDFDocument.create();
      pdf.addPage([400, 200]);
      const plot = path.join(dir, 'plot.pdf');
      fs.writeFileSync(plot, await pdf.save());
      const small = drawing();
      expect((await pictureToLookAt(plot, small.draw))?.mimeType).toBe('image/png');
      expect(small.asked).toEqual([{ width: 1568, height: 784 }]);
      // Too much for a provider as PNG: as JPEG.
      expect(await pictureToLookAt(plot, drawing(4 * 1024 * 1024).draw)).toEqual({
        data: Buffer.from('jpeg').toString('base64'),
        mimeType: 'image/jpeg',
      });
      expect(
        await pictureToLookAt(plot, () => Promise.reject(new Error('cannot draw'))),
      ).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what the agent may look at', () => {
  it('a file of the opened folder, a picture of a message typed to it, and nothing beside those', () => {
    const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-may-look-')));
    try {
      const folder = path.join(temp, 'paper');
      const agentData = path.join(temp, 'storage', 'agent');
      const kept = messagePictures(agentData).put({ data: makePng({ width: 2, height: 2 }) });
      const pictures = path.join(agentData, 'pictures');
      const file = path.join(pictures, `${kept.sha256}.png`);
      fs.copyFileSync(file, path.join(pictures, 'notes.png'));
      fs.copyFileSync(file, path.join(agentData, `${kept.sha256}.png`));
      const link = path.join(pictures, `${'a'.repeat(64)}.png`);
      fs.symlinkSync(file, link);
      const may = (asked: string) => mayLookAt(asked, { folder, agentData });
      expect([path.join(folder, 'figures/plot.png'), file].map(may)).toEqual([true, true]);
      expect(
        [
          path.join(pictures, 'notes.png'),
          path.join(agentData, `${kept.sha256}.png`),
          path.join(pictures, '..', 'waiting.json'),
          path.join(pictures, `${'b'.repeat(64)}.png`),
          link,
        ].map(may),
      ).toEqual([false, false, false, false, false]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('platform', () => {
  it("reads the login shell's environment between markers", () => {
    const output =
      'motd text\n__PALIMTEX_ENV_START__PATH=/opt/homebrew/bin:/usr/bin\0HOME=/Users/someone\0EMPTY=\0__PALIMTEX_ENV_END__';
    expect(parseEnvOutput(output)).toEqual({
      PATH: '/opt/homebrew/bin:/usr/bin',
      HOME: '/Users/someone',
      EMPTY: '',
    });
    expect(parseEnvOutput('no markers')).toBeUndefined();
  });

  it('adds missing folders to PATH, whatever its case', () => {
    expect(
      withPathEntries({ PATH: '/usr/bin' }, ['/usr/bin', '/Library/TeX/texbin'], ':').PATH,
    ).toBe('/usr/bin:/Library/TeX/texbin');
    expect(withPathEntries({ Path: 'C:\\Windows' }, ['C:\\texlive\\bin'], ';').Path).toBe(
      'C:\\Windows;C:\\texlive\\bin',
    );
  });

  it("puts the packaged app's own CLI first, even when another palimtex is on PATH", () => {
    const bin = '/Applications/PalimTeX.app/Contents/Resources/bin';
    expect(
      withPathEntries({ PATH: `/opt/homebrew/bin:${bin}:/usr/bin` }, ['/usr/bin'], ':', [bin]).PATH,
    ).toBe(`${bin}:/opt/homebrew/bin:/usr/bin`);
  });

  it("keeps the app's data apart from core's records", () => {
    expect(appDataFolder('/Users/someone/Library/Application Support')).toBe(
      '/Users/someone/Library/Application Support/PalimTeX/desktop',
    );
  });

  it('flushes pending FileMemento updates on finish before host exit (KF-D187)', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-memento-'));
    try {
      const stateFile = path.join(temp, 'workspace', 'state.json');
      const memento = new FileMemento(stateFile);
      void memento.update('palimtex.commentDrafts:docview:main.tex:held', [
        {
          relPath: 'main.tex',
          source: 'Words.',
          edits: [{ from: 5, to: 5, replacement: ' now' }],
          goesOnFrom: [],
        },
      ]);
      await memento.finish();
      const reopened = new FileMemento(stateFile);
      expect(reopened.get('palimtex.commentDrafts:docview:main.tex:held')).toEqual([
        {
          relPath: 'main.tex',
          source: 'Words.',
          edits: [{ from: 5, to: 5, replacement: ' now' }],
          goesOnFrom: [],
        },
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
