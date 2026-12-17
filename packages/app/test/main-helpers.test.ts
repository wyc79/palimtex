import { describe, expect, it, vi } from 'vitest';
import { appDataFolder, withPathEntries } from '../src/platform/index.js';
import { parseEnvOutput } from '../src/platform/posix.js';

vi.mock('electron', () => ({ protocol: {} }));

const { injectIntoHead, isInsideRoot, mimeType } = await import('../src/main/protocols.js');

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
});
