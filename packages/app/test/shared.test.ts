import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { URI } from 'vscode-uri';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { menuGroups, readContributions } from '../src/shared/contributions.js';
import {
  appKeybindings,
  chordAccelerator,
  chordLabel,
  chordOf,
  normalizeChord,
  platformKeybindings,
  resolveKeybinding,
  type KeyPress,
} from '../src/shared/keybindings.js';
import type { MenuItemDto } from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import {
  SIDE_TABS,
  sideTabRows,
  sideTabs,
  type SideTab,
  type SideTabChoice,
} from '../src/shared/side-tabs.js';
import {
  parseWebviewUrl,
  webviewIndexUrl,
  webviewResourceUri,
} from '../src/shared/webview-urls.js';
import { whenHolds } from '../src/shared/when.js';
import { filterItems, matchScore, stripIcons } from '../src/workbench/quick-input.js';
import { SidePanel, afterMenu, sideTabMenu } from '../src/workbench/side-panel.js';
import { fakeGlobals, type FakeElement } from './support/fake-page.js';

const manifestPath = fileURLToPath(new URL('../../extension/package.json', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;

function press(key: string, mods: Partial<KeyPress> = {}, code?: string): KeyPress {
  return {
    key,
    code: code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  };
}

describe('rpc', () => {
  function pair() {
    const [a, b] = memoryTransportPair();
    return [new RpcEndpoint(a), new RpcEndpoint(b)] as const;
  }

  it('answers requests and carries errors back as rejections', async () => {
    const [client, server] = pair();
    server.handle('add', (p: { a: number; b: number }) => p.a + p.b);
    server.handle('fail', () => {
      throw new Error('no such file');
    });
    await expect(client.request('add', { a: 2, b: 3 })).resolves.toBe(5);
    await expect(client.request('fail')).rejects.toThrow('no such file');
    await expect(client.request('missing')).rejects.toThrow(/missing/);
  });

  it('delivers a notification sent before a reply before that reply resolves', async () => {
    const [client, server] = pair();
    const seen: string[] = [];
    client.on('progress', (p: { step: string }) => seen.push(p.step));
    server.handle('work', () => {
      server.notify('progress', { step: 'half' });
      return 'done';
    });
    const result = await client.request('work');
    seen.push(result as string);
    expect(seen).toEqual(['half', 'done']);
  });

  it('fails waiting requests when closed', async () => {
    const [client, server] = pair();
    server.handle('slow', () => new Promise(() => undefined));
    const waiting = client.request('slow');
    client.close('host stopped');
    await expect(waiting).rejects.toThrow('host stopped');
    await expect(client.request('slow')).rejects.toThrow('host stopped');
  });
});

describe('when clauses', () => {
  const context: Record<string, unknown> = {
    activeCustomEditorId: 'palimtex.documentView',
    sideBarFocus: false,
    panelFocus: false,
    terminalFocus: false,
    inQuickOpen: false,
    webviewId: 'palimtex.pdfView',
    'palimtex.pdfReaderMode': true,
    resourceExtname: '.tex',
    count: 3,
    lang: 'latex',
    other: 'markdown',
    langs: ['latex', 'bibtex'],
  };
  const lookup = (key: string) => context[key] as never;

  it('evaluates every clause in the extension manifest without failing to parse', () => {
    const contributions = readContributions(manifest);
    const clauses = [
      ...Object.values(contributions.menus).flatMap((items) => items.map((item) => item.when)),
      ...contributions.keybindings.map((binding) => binding.when),
    ].filter((when): when is string => typeof when === 'string');
    expect(clauses.length).toBeGreaterThan(10);
    // A clause that does not parse is false; "false" is the only one meant to be.
    const parsedFalse = clauses.filter((when) => when !== 'false' && !parses(when));
    expect(parsedFalse).toEqual([]);
  });

  it("follows the Document View keybindings' focus rules", () => {
    const when =
      "activeCustomEditorId == 'palimtex.documentView' && !terminalFocus && !sideBarFocus && !panelFocus && !inQuickOpen";
    expect(whenHolds(when, lookup)).toBe(true);
    expect(whenHolds(when, (key) => (key === 'sideBarFocus' ? true : lookup(key)))).toBe(false);
  });

  it('handles operators', () => {
    expect(whenHolds("webviewId == 'palimtex.pdfView' && !palimtex.pdfReaderMode", lookup)).toBe(
      false,
    );
    expect(
      whenHolds("webviewId == 'palimtex.documentView' || webviewId == 'palimtex.pdfView'", lookup),
    ).toBe(true);
    expect(whenHolds('resourceExtname =~ /\\.(tex|bib)$/', lookup)).toBe(true);
    // As in VS Code, the left of `in` is a context key whose value is looked for.
    expect(whenHolds('lang in langs', lookup)).toBe(true);
    expect(whenHolds('other not in langs', lookup)).toBe(true);
    expect(whenHolds('count >= 3 && count < 4', lookup)).toBe(true);
    expect(whenHolds('(sideBarFocus || panelFocus) && true', lookup)).toBe(false);
    expect(whenHolds(undefined, lookup)).toBe(true);
    expect(whenHolds('a && (', lookup)).toBe(false);
  });

  function parses(when: string): boolean {
    // Every name true makes a well-formed clause hold unless it compares or negates.
    return whenHolds(`(${when}) || true`, () => true);
  }
});

describe('keybindings', () => {
  it('normalizes chords for each platform', () => {
    expect(normalizeChord('cmd+Shift+Z', 'darwin')).toBe('shift+meta+z');
    expect(normalizeChord('CmdOrCtrl+S', 'darwin')).toBe('meta+s');
    expect(normalizeChord('CmdOrCtrl+S', 'win32')).toBe('ctrl+s');
    expect(normalizeChord('ctrl+shift+`', 'linux')).toBe('ctrl+shift+`');
  });

  it('reads letters by key position, so other layouts still match', () => {
    // A layout where the S key types another letter still runs Cmd+S.
    expect(chordOf(press('ß', { metaKey: true }, 'KeyS'))).toBe('meta+s');
    expect(chordOf(press('ArrowLeft', { altKey: true }))).toBe('alt+left');
  });

  it("lets the extension's Document View binding win where its when holds", () => {
    const contributions = readContributions(manifest);
    const bindings = [
      ...appKeybindings('darwin'),
      ...platformKeybindings(contributions.keybindings, 'darwin'),
    ];
    const inDocumentView = (key: string) =>
      (key === 'activeCustomEditorId' ? 'palimtex.documentView' : undefined) as never;
    expect(
      resolveKeybinding(bindings, press('b', { metaKey: true }), inDocumentView)?.command,
    ).toBe('palimtex.doc.toggleBold');
    // Elsewhere ⌘B is nothing: Files is ⇧⌘E (KF D54).
    expect(resolveKeybinding(bindings, press('b', { metaKey: true }), () => undefined)).toBe(
      undefined,
    );
    // On Windows the same bindings use Ctrl.
    const windows = platformKeybindings(contributions.keybindings, 'win32');
    expect(windows.find((b) => b.command === 'palimtex.doc.redo')?.chord).toBe('ctrl+y');
  });

  it('labels and accelerators follow the platform', () => {
    expect(chordLabel('shift+meta+p', 'darwin')).toBe('⇧⌘P');
    expect(chordLabel('ctrl+shift+p', 'win32')).toBe('Ctrl+Shift+P');
    expect(chordAccelerator('shift+meta+p', 'darwin')).toBe('Shift+Command+P');
    expect(chordAccelerator('meta+p', 'linux')).toBe('Super+P');
  });
});

describe('contributions', () => {
  it("reads the extension's views, custom editors, commands and setting defaults", () => {
    const contributions = readContributions(manifest);
    expect(contributions.views.map((view) => view.id)).toContain('palimtex.reviewSidebar');
    expect(contributions.customEditors.map((editor) => editor.viewType)).toEqual(
      expect.arrayContaining(['palimtex.documentView', 'palimtex.pdfView']),
    );
    expect(contributions.commands.some((c) => c.command === 'palimtex.renderPdf')).toBe(true);
    expect(contributions.settingDefaults['palimtex.agentLaunch']).toBeDefined();
  });

  it('orders menu groups as VS Code does', () => {
    const groups = menuGroups(
      [
        { command: 'c', group: 'z@1' },
        { command: 'a', group: 'navigation@2' },
        { command: 'b', group: 'navigation@1' },
        { command: 'd' },
        { command: 'hidden', when: 'false' },
      ],
      (when) => when !== 'false',
    );
    expect(groups.map((group) => group.map((item) => item.command))).toEqual([
      ['b', 'a'],
      ['c'],
      ['d'],
    ]);
  });
});

describe('webview URLs', () => {
  it('maps a file to its webview URL and back', () => {
    const file = URI.file('/projects/paper one/figures/plot.png');
    const url = webviewResourceUri('w1xwv2', file).toString();
    expect(url.startsWith('palimtex-webview://w1xwv2/__res/projects/')).toBe(true);
    expect(parseWebviewUrl(url)).toEqual({
      id: 'w1xwv2',
      kind: 'resource',
      fsPath: file.fsPath,
    });
    expect(parseWebviewUrl(webviewIndexUrl('w1xwv2', 3))).toEqual({ id: 'w1xwv2', kind: 'index' });
    expect(parseWebviewUrl('palimtex-webview://w1xwv2/elsewhere.js')).toBeUndefined();
    expect(parseWebviewUrl('https://example.com/__res/etc/passwd')).toBeUndefined();
  });
});

describe('quick input filtering', () => {
  const items = [
    { label: 'PalimTeX: Render PDF' },
    { label: 'recent', separator: true },
    { label: 'PalimTeX: Set Render Output Folder' },
    { label: 'File: Save', description: 'workbench' },
    { label: 'Always here', alwaysShow: true },
  ];

  it('keeps unfiltered order, separators included, when the query is empty', () => {
    expect(filterItems(items, '')).toEqual([0, 1, 2, 3, 4]);
  });

  it('ranks direct matches first, drops separators, keeps alwaysShow items', () => {
    expect(filterItems(items, 'render')).toEqual([0, 2, 4]);
    expect(filterItems(items, 'rpdf')[0]).toBe(0);
    expect(filterItems(items, 'workbench')).toEqual([4]);
    expect(filterItems(items, 'workbench', { matchOnDescription: true })).toEqual([3, 4]);
    expect(matchScore('zz', 'Render')).toBe(0);
  });

  it('strips icon names from labels', () => {
    expect(stripIcons('$(gear) Settings')).toBe('Settings');
  });
});

describe('the tabs of the right side (0.2, Choosing the tabs)', () => {
  const on = (tabs: readonly SideTabChoice[]) => tabs.filter((tab) => tab.on).map(({ id }) => id);
  const order = (tabs: readonly SideTabChoice[]) => tabs.map(({ id }) => id);
  const DEFAULT: SideTab[] = ['review', 'agent', 'todos', 'history', 'terminal'];

  it('starts with Review, Agent, To-dos, History and Terminal; Threads and Output are off', () => {
    expect(on(sideTabs(undefined))).toEqual(DEFAULT);
    expect(order(sideTabs(undefined))).toEqual(SIDE_TABS.map(({ id }) => id));
    expect(sideTabRows(undefined).map(({ label }) => label)).toEqual([
      'Review',
      'Agent',
      'To-dos',
      'Threads',
      'History',
      'Terminal',
      'Output',
    ]);
    expect(sideTabRows(undefined).filter(({ always }) => always)).toEqual([
      { id: 'review', label: 'Review', on: true, always: true },
    ]);
  });

  it('keeps the person’s order and choice, Review always there, whatever was saved', () => {
    const saved = [
      { id: 'terminal', on: true },
      { id: 'review', on: false },
      { id: 'agent', on: false },
    ];
    // A tab they never saw is as it is by default, after the one it follows there.
    expect(order(sideTabs(saved))).toEqual([
      'terminal',
      'output',
      'review',
      'agent',
      'todos',
      'threads',
      'history',
    ]);
    expect(on(sideTabs(saved))).toEqual(['terminal', 'review', 'todos', 'history']);
    for (const odd of [null, 7, 'terminal', {}, [null, 3, { id: 'gone', on: true }, {}]]) {
      expect(sideTabs(odd)).toEqual(sideTabs(undefined));
    }
    expect(sideTabs([...saved, { id: 'terminal', on: false }])).toEqual(sideTabs(saved));
    expect(sideTabs(sideTabs(saved))).toEqual(sideTabs(saved));
  });

  it('a right click offers every tab, ticked, and moving the one it is on past its neighbour', () => {
    const tabs = sideTabs(undefined);
    const inSight = (id: SideTab) => on(tabs).includes(id);
    const menu = sideTabMenu(tabs, 'history', inSight);
    expect(menu.map((item) => item.label ?? '-')).toEqual([
      ...['Review', 'Agent', 'To-dos', 'Threads', 'History', 'Terminal', 'Output'],
      ...['-', 'Move History Left', 'Move History Right'],
    ]);
    expect(menu.slice(0, 7).map((item) => item.checked)).toEqual([
      true,
      true,
      true,
      false,
      true,
      true,
      false,
    ]);
    expect(menu[0]).toMatchObject({ type: 'checkbox', enabled: false });
    // Past To-dos, though Threads, which is not in the row, is between them.
    const left = afterMenu(tabs, menu.at(-2)!.id!, inSight);
    expect(on(left)).toEqual(['review', 'agent', 'history', 'todos', 'terminal']);
    expect(on(afterMenu(left, 'right:history', inSight))).toEqual(DEFAULT);
    expect(on(afterMenu(tabs, 'show:threads', inSight))).toContain('threads');
    expect(on(afterMenu(tabs, 'show:agent', inSight))).not.toContain('agent');
    // Nowhere to go at the ends; beside the tabs there is none to move.
    expect(sideTabMenu(tabs, 'review', inSight).at(-2)!.enabled).toBe(false);
    expect(sideTabMenu(tabs, 'terminal', inSight).at(-1)!.enabled).toBe(false);
    expect(sideTabMenu(tabs, undefined, inSight)).toHaveLength(7);
  });

  describe('in the window', () => {
    beforeEach(() => {
      for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
      vi.stubGlobal('requestAnimationFrame', () => 0);
    });
    afterEach(() => void vi.unstubAllGlobals());

    function panel(saved?: unknown) {
      const parent = document.createElement('div');
      const kept: SideTabChoice[][] = [];
      const menus: MenuItemDto[][] = [];
      let answer: string | undefined;
      let visible = true;
      const side = new SidePanel(
        parent,
        {
          isVisible: () => visible,
          setVisible: (next) => void (visible = next),
          setMinWidth: () => undefined,
          popupMenu: (items) => {
            menus.push(items);
            return Promise.resolve(answer);
          },
          saveTabs: (tabs) => void kept.push(tabs),
        },
        'Hide',
        saved,
      );
      const strip = (parent as unknown as FakeElement).querySelector('.side-tabs')!;
      const row = () =>
        strip
          .querySelectorAll('.side-tab')
          .filter((tab) => !tab.classList.contains('hidden'))
          .map((tab) => tab.textContent);
      const rightClick = async (label: string, chosen?: string) => {
        answer = chosen;
        strip.rightClick(
          strip.querySelectorAll('.side-tab').find((tab) => tab.textContent === label),
        );
        await Promise.resolve();
        await Promise.resolve();
      };
      return { side, row, kept, menus, rightClick, visible: () => visible };
    }

    it('has the tabs chosen, in their order; one that is off comes up when something needs it, and stays', () => {
      const { side, row } = panel([
        { id: 'history', on: true },
        { id: 'review', on: true },
        { id: 'agent', on: false },
        { id: 'todos', on: true },
        { id: 'terminal', on: false },
      ]);
      expect(row()).toEqual(['History', 'Review', 'To-dos']);
      side.select('terminal', false); // a send goes there
      expect([row(), side.active]).toEqual([
        ['History', 'Review', 'To-dos', 'Terminal'],
        'terminal',
      ]);
      side.select('review', false);
      expect(row()).toContain('Terminal');
      // The agent has something to say.
      side.mark('agent', false);
      expect(row()).not.toContain('Agent');
      side.mark('agent', true);
      expect(row()).toEqual(['History', 'Review', 'Agent', 'To-dos', 'Terminal']);
      // Another change, in Settings or another window, does not take away what came up.
      side.setTabs(
        sideTabs([
          { id: 'review', on: true },
          { id: 'terminal', on: false },
        ]),
      );
      expect(row()).toEqual(['Review', 'Agent', 'To-dos', 'History', 'Terminal']);
    });

    it('a right click turns a tab off and moves one, kept for every paper; the one shown gives way to Review', async () => {
      const { side, row, kept, menus, rightClick, visible } = panel();
      expect(row()).toEqual(['Review', 'Agent', 'To-dos', 'History', 'Terminal']);
      side.select('history', false);
      await rightClick('History', 'show:history');
      expect(menus).toHaveLength(1);
      expect([row(), side.active]).toEqual([['Review', 'Agent', 'To-dos', 'Terminal'], 'review']);
      await rightClick('Terminal', 'left:terminal');
      expect(row()).toEqual(['Review', 'Agent', 'Terminal', 'To-dos']);
      expect(kept).toHaveLength(2);
      expect(sideTabs(kept.at(-1))).toEqual(kept.at(-1));
      // The menu closed with nothing chosen.
      await rightClick('Review');
      expect(kept).toHaveLength(2);
      // The panel hidden, a change of the tabs does not bring it back.
      side.toggleTab('review');
      expect(visible()).toBe(false);
      side.setTabs(sideTabs(undefined));
      expect(visible()).toBe(false);
    });
  });
});
