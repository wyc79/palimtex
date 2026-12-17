/**
 * Settings in layers, as VS Code reads them: the extension's defaults, then the app's own
 * defaults (`HostInitParams.settingDefaults`), then the person's settings
 * (`<app data>/settings.json`), then the project's `.vscode/settings.json` (so a project shared
 * with VS Code behaves the same). Files are JSON with comments; `update` keeps their comments.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { ConfigurationTarget, EventEmitter } from './types.js';

export interface ConfigurationChangeEvent {
  affectsConfiguration(section: string): boolean;
}

export interface InspectResult<T> {
  key: string;
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

export interface WorkspaceConfiguration {
  get<T>(section: string): T | undefined;
  get<T>(section: string, defaultValue: T): T;
  has(section: string): boolean;
  inspect<T>(section: string): InspectResult<T> | undefined;
  update(section: string, value: unknown, target?: ConfigurationTarget | boolean): Promise<void>;
  readonly [key: string]: unknown;
}

type Flat = Record<string, unknown>;

function readSettingsFile(file: string): Flat {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true }) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Flat) : {};
}

/** The value at `key` in a settings object: flat dotted keys, or nested objects under a prefix. */
function lookup(settings: Flat, key: string): unknown {
  if (key in settings) return settings[key];
  // `latex-workshop.latex` asked for as an object: gather `latex-workshop.latex.*` keys.
  const prefix = `${key}.`;
  const nested: Flat = {};
  let found = false;
  for (const [name, value] of Object.entries(settings)) {
    if (name.startsWith(prefix)) {
      nested[name.slice(prefix.length)] = value;
      found = true;
    }
  }
  if (found) return nested;
  // A dotted key inside an object value (`{ "palimtex": { "engine": "xelatex" } }`).
  const dot = key.lastIndexOf('.');
  if (dot > 0) {
    const parent = lookup(settings, key.slice(0, dot));
    if (parent && typeof parent === 'object' && !Array.isArray(parent)) {
      return (parent as Flat)[key.slice(dot + 1)];
    }
  }
  return undefined;
}

export class ConfigurationService {
  private user: Flat;
  private workspace: Flat;
  private readonly watchers: fs.FSWatcher[] = [];
  readonly onDidChange = new EventEmitter<ConfigurationChangeEvent>();

  constructor(
    private readonly defaults: Flat,
    readonly userFile: string,
    readonly workspaceFile: string | undefined,
  ) {
    this.user = readSettingsFile(userFile);
    this.workspace = workspaceFile ? readSettingsFile(workspaceFile) : {};
    this.watchFile(userFile, () => this.reload());
    if (workspaceFile) this.watchFile(workspaceFile, () => this.reload());
  }

  private watchFile(file: string, onChange: () => void): void {
    const dir = path.dirname(file);
    const name = path.basename(file);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      return;
    }
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_event, changed) => {
        if (!changed || changed.toString() === name) onChange();
      });
      watcher.on('error', () => undefined);
      this.watchers.push(watcher);
    } catch {
      // Not watchable: changes made elsewhere are read at the next start.
    }
  }

  /** Read both files again and announce the keys whose value changed. */
  reload(): void {
    const before = { ...this.user, ...this.workspace };
    this.user = readSettingsFile(this.userFile);
    this.workspace = this.workspaceFile ? readSettingsFile(this.workspaceFile) : {};
    const after = { ...this.user, ...this.workspace };
    const changed = new Set<string>();
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.add(key);
    }
    if (changed.size > 0) this.fire(changed);
  }

  private fire(keys: Set<string>): void {
    this.onDidChange.fire({
      affectsConfiguration: (section: string) =>
        [...keys].some(
          (key) =>
            key === section || key.startsWith(`${section}.`) || section.startsWith(`${key}.`),
        ),
    });
  }

  value(key: string): unknown {
    for (const layer of [this.workspace, this.user, this.defaults]) {
      const found = lookup(layer, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  inspect(key: string): InspectResult<unknown> {
    return {
      key,
      defaultValue: lookup(this.defaults, key),
      globalValue: lookup(this.user, key),
      workspaceValue: lookup(this.workspace, key),
      workspaceFolderValue: lookup(this.workspace, key),
    };
  }

  async update(key: string, value: unknown, target: ConfigurationTarget): Promise<void> {
    const file = target === ConfigurationTarget.Global ? this.userFile : this.workspaceFile;
    if (!file) throw new Error('No folder is open, so there are no workspace settings to write');
    let text = '{}';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const edits = modify(text, [key], value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
    });
    fs.writeFileSync(file, applyEdits(text, edits), 'utf8');
    if (target === ConfigurationTarget.Global) this.user = readSettingsFile(file);
    else this.workspace = readSettingsFile(file);
    this.fire(new Set([key]));
  }

  /** `workspace.getConfiguration(section)`. */
  section(section?: string): WorkspaceConfiguration {
    const full = (key: string) => (section ? `${section}.${key}` : key);
    const config = {
      get: <T>(key: string, defaultValue?: T): T | undefined => {
        const found = this.value(full(key));
        return (found === undefined ? defaultValue : found) as T | undefined;
      },
      has: (key: string): boolean => this.value(full(key)) !== undefined,
      inspect: <T>(key: string): InspectResult<T> | undefined =>
        this.inspect(full(key)) as InspectResult<T>,
      update: async (key: string, value: unknown, target?: ConfigurationTarget | boolean) => {
        // VS Code: `true` is Global, `false` Workspace, none Workspace when a folder is open.
        const resolved =
          target === true
            ? ConfigurationTarget.Global
            : target === false
              ? ConfigurationTarget.Workspace
              : (target ??
                (this.workspaceFile ? ConfigurationTarget.Workspace : ConfigurationTarget.Global));
        await this.update(full(key), value, resolved);
      },
    };
    return config as WorkspaceConfiguration;
  }

  dispose(): void {
    for (const watcher of this.watchers) watcher.close();
  }
}
