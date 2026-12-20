import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  collab,
  getSyncedVersion,
  receiveUpdates,
  sendableUpdates,
  type Update,
} from '@codemirror/collab';
import { ChangeSet, EditorState, Text } from '@codemirror/state';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigurationService } from '../src/host/vscode/configuration.js';
import { DocumentRegistry, detectEol } from '../src/host/vscode/documents.js';
import { EditorService } from '../src/host/vscode/editors.js';
import { setRuntime, type Runtime } from '../src/host/vscode/runtime.js';
import { WebviewService } from '../src/host/vscode/webviews.js';
import {
  ConfigurationTarget,
  Position,
  Range,
  Uri,
  WorkspaceEdit,
} from '../src/host/vscode/types.js';
import type { DocUpdatesParams, OpenTextParams, TabsStateDto } from '../src/shared/protocol.js';

let dir: string;
let registry: DocumentRegistry;
let broadcasts: DocUpdatesParams[];
let dirty: boolean[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-app-docs-'));
  registry = new DocumentRegistry();
  broadcasts = [];
  dirty = [];
  registry.clients = {
    updates: (params) => broadcasts.push(params),
    dirty: (_uri, value) => dirty.push(value),
  };
});

afterEach(() => {
  registry.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, text: string): Uri {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return Uri.file(file);
}

/** A source editor in the workbench: a collab client of the host's document. */
function client(version: number, lines: string[]) {
  let state = EditorState.create({
    doc: Text.of(lines),
    extensions: [collab({ startVersion: version })],
  });
  return {
    type(at: number, text: string) {
      state = state.update({ changes: { from: at, insert: text } }).state;
    },
    pending: () =>
      sendableUpdates(state).map((u) => ({ clientID: u.clientID, changes: u.changes.toJSON() })),
    version: () => getSyncedVersion(state),
    receive(params: DocUpdatesParams) {
      const fresh = params.updates.slice(getSyncedVersion(state) - params.version);
      const updates: Update[] = fresh.map((u) => ({
        clientID: u.clientID,
        changes: ChangeSet.fromJSON(u.changes),
      }));
      state = receiveUpdates(state, updates).state;
    },
    text: () => state.doc.toString(),
  };
}

describe('documents', () => {
  it('keeps a file with Windows line endings as it is, counting offsets as VS Code does', async () => {
    const uri = write('crlf.tex', 'first line\r\nsecond line\r\n');
    const doc = await registry.open(uri);
    expect(detectEol('a\r\nb\r\nc\n')).toBe('\r\n');
    expect(doc.getText()).toBe('first line\r\nsecond line\r\n');
    expect(doc.lineCount).toBe(3);
    // The second line starts after "first line" and its two-character line break.
    expect(doc.offsetAt(new Position(1, 0))).toBe(12);
    expect(doc.positionAt(12)).toEqual(new Position(1, 0));
    expect(doc.getText(new Range(1, 0, 1, 6))).toBe('second');
  });

  it("applies the extension's WorkspaceEdit and tells source editors", async () => {
    const uri = write('main.tex', 'Hello world.\n');
    const doc = await registry.open(uri);
    const changes: unknown[] = [];
    registry.onDidChange.event((event) => changes.push(...event.contentChanges));
    const edit = new WorkspaceEdit();
    edit.replace(uri, new Range(0, 6, 0, 11), 'there');
    expect(await registry.applyEdit(edit)).toBe(true);
    expect(doc.getText()).toBe('Hello there.\n');
    expect(doc.isDirty).toBe(true);
    expect(dirty).toEqual([true]);
    expect(changes).toHaveLength(1);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]!.version).toBe(0);
  });

  it('refuses overlapping edits to one file', async () => {
    const uri = write('main.tex', 'abcdef\n');
    await registry.open(uri);
    const edit = new WorkspaceEdit();
    edit.replace(uri, new Range(0, 0, 0, 3), 'X');
    edit.replace(uri, new Range(0, 2, 0, 4), 'Y');
    expect(await registry.applyEdit(edit)).toBe(false);
  });

  it('brings two source editors and the extension to the same text', async () => {
    const uri = write('main.tex', 'Alpha.\nBeta.\n');
    const doc = await registry.open(uri);
    const lines = doc.cmText.toJSON();
    const left = client(doc.collabVersion, lines);
    const right = client(doc.collabVersion, lines);

    left.type(0, 'L ');
    right.type(7, 'R ');
    // Left reaches the host first; right's push is on an old version and is refused.
    expect(registry.push(uri, left.version(), left.pending())).toBe(true);
    expect(registry.push(uri, right.version(), right.pending())).toBe(false);
    // The extension edits meanwhile.
    const edit = new WorkspaceEdit();
    edit.insert(uri, new Position(1, 5), '!');
    await registry.applyEdit(edit);
    // Everyone receives the host's ordered updates; right rebases and pushes again.
    for (const params of broadcasts) {
      left.receive(params);
      right.receive(params);
    }
    const before = broadcasts.length;
    expect(registry.push(uri, right.version(), right.pending())).toBe(true);
    for (const params of broadcasts.slice(before)) {
      left.receive(params);
      right.receive(params);
    }
    expect(doc.getText()).toBe('L Alpha.\nR Beta.!\n');
    expect(left.text()).toBe(doc.getText());
    expect(right.text()).toBe(doc.getText());
    expect(left.pending()).toEqual([]);
    expect(right.pending()).toEqual([]);
  });

  it('saves with the line endings the file had', async () => {
    const uri = write('win.tex', 'one\r\ntwo\r\n');
    const doc = await registry.open(uri);
    const edit = new WorkspaceEdit();
    edit.insert(uri, new Position(1, 0), 'added\n');
    await registry.applyEdit(edit);
    expect(await registry.save(doc)).toBe(true);
    expect(fs.readFileSync(uri.fsPath, 'utf8')).toBe('one\r\nadded\r\ntwo\r\n');
    expect(doc.isDirty).toBe(false);
    expect(dirty).toEqual([true, false]);
  });

  it('reloads from disk only when there are no unsaved changes', async () => {
    const uri = write('main.tex', 'v1\n');
    const doc = await registry.open(uri);
    fs.writeFileSync(uri.fsPath, 'v2 from an agent\n');
    await registry.reloadIfChanged(doc);
    expect(doc.getText()).toBe('v2 from an agent\n');
    expect(doc.isDirty).toBe(false);

    const edit = new WorkspaceEdit();
    edit.insert(uri, new Position(0, 0), 'mine ');
    await registry.applyEdit(edit);
    fs.writeFileSync(uri.fsPath, 'v3\n');
    await registry.reloadIfChanged(doc);
    expect(doc.getText()).toBe('mine v2 from an agent\n');
    await registry.revert(doc);
    expect(doc.getText()).toBe('v3\n');
  });
});

describe('KF-D79 a file opened again while it is open (its typing was no longer saved)', () => {
  /** The page as it is: one view per file, and its tabs told to the host before or after. */
  function editorsWith(tellTabs: 'before' | 'after') {
    const editors = new EditorService(registry, new WebviewService());
    const open: { id: string; uri: string }[] = [];
    const tabs = (): TabsStateDto => ({
      groups: [
        {
          tabs: open.map(({ id }) => ({ id, kind: 'text', label: id })),
          activeTabId: open.at(-1)?.id,
        },
      ],
      activeGroup: 0,
      focus: 'editor',
    });
    const request = async (_method: string, p: OpenTextParams) => {
      let shown = open.find((view) => view.uri === p.uri.path);
      if (!shown) open.push((shown = { id: p.editorId, uri: p.uri.path }));
      if (tellTabs === 'before') editors.tabsChanged(tabs());
      else setTimeout(() => editors.tabsChanged(tabs()), 0);
      return { editorId: shown.id };
    };
    setRuntime({ workbench: { request }, init: {} } as unknown as Runtime);
    return {
      editors,
      closeAll: () => {
        open.length = 0;
        editors.tabsChanged(tabs());
      },
    };
  }

  for (const tellTabs of ['before', 'after'] as const) {
    it(`stays open and takes its typing (the page tells its tabs ${tellTabs} it answers)`, async () => {
      const uri = write('notes.md', 'one');
      const { editors, closeAll } = editorsWith(tellTabs);
      for (let i = 0; i < 4; i++) {
        await editors.open(uri);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const doc = registry.get(uri)!;
      expect(doc?.isClosed).toBe(false);
      const editor = client(doc.collabVersion, doc.cmText.toJSON());
      editor.type(3, ' two');
      expect(registry.push(uri, editor.version(), editor.pending())).toBe(true);
      expect(await registry.save(doc)).toBe(true);
      expect(fs.readFileSync(uri.fsPath, 'utf8')).toBe('one two');
      // Its one view closed, the host lets go of it.
      closeAll();
      expect(registry.get(uri)).toBeUndefined();
    });
  }
});

describe('configuration', () => {
  it('layers defaults, user and project settings, and keeps comments when writing', async () => {
    const userFile = path.join(dir, 'user', 'settings.json');
    const workspaceFile = path.join(dir, 'project', '.vscode', 'settings.json');
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
    fs.writeFileSync(userFile, '{ "palimtex.engine": "xelatex" }');
    fs.writeFileSync(
      workspaceFile,
      '{\n  // chosen for this paper\n  "palimtex.agentCommand": "codex"\n}\n',
    );
    const service = new ConfigurationService(
      {
        'palimtex.engine': 'pdflatex',
        'palimtex.agentLaunch': 'terminal',
        'palimtex.agentCommand': 'claude',
      },
      userFile,
      workspaceFile,
    );
    try {
      const config = service.section('palimtex');
      expect(config.get('engine')).toBe('xelatex');
      expect(config.get('agentCommand')).toBe('codex');
      expect(config.get('agentLaunch')).toBe('terminal');
      expect(config.get('missing', 7)).toBe(7);

      const affected: boolean[] = [];
      service.onDidChange.event((event) => affected.push(event.affectsConfiguration('palimtex')));
      await config.update('agentLaunch', 'clipboard');
      expect(config.get('agentLaunch')).toBe('clipboard');
      const written = fs.readFileSync(workspaceFile, 'utf8');
      expect(written).toContain('// chosen for this paper');
      expect(written).toContain('"palimtex.agentLaunch": "clipboard"');
      await config.update('engine', 'lualatex', ConfigurationTarget.Global);
      expect(JSON.parse(fs.readFileSync(userFile, 'utf8'))['palimtex.engine']).toBe('lualatex');
      expect(affected).toEqual([true, true]);
      expect(service.inspect('palimtex.engine')).toMatchObject({
        defaultValue: 'pdflatex',
        globalValue: 'lualatex',
      });
    } finally {
      service.dispose();
    }
  });
});
