/**
 * The extension manifest's `contributes`, read the way VS Code reads it, for the app's command
 * palette, menus, keybindings and setting defaults. Pure: callers pass the parsed package.json.
 */

export interface CommandContribution {
  command: string;
  title: string;
  category?: string;
}

export interface MenuItemContribution {
  command?: string;
  submenu?: string;
  when?: string;
  group?: string;
}

export interface KeybindingContribution {
  command: string;
  key: string;
  mac?: string;
  win?: string;
  linux?: string;
  when?: string;
  args?: unknown;
}

export interface Contributions {
  commands: CommandContribution[];
  menus: Record<string, MenuItemContribution[]>;
  submenus: { id: string; label: string }[];
  keybindings: KeybindingContribution[];
  /** Every setting's default value, keyed by its full name (`palimtex.engine`). */
  settingDefaults: Record<string, unknown>;
  customEditors: { viewType: string; displayName: string; filenamePatterns: string[] }[];
  views: { id: string; name: string; container: string }[];
}

interface ManifestShape {
  contributes?: {
    commands?: CommandContribution[];
    menus?: Record<string, MenuItemContribution[]>;
    submenus?: { id: string; label: string }[];
    keybindings?: KeybindingContribution[];
    configuration?:
      | { properties?: Record<string, { default?: unknown }> }
      | { properties?: Record<string, { default?: unknown }> }[];
    customEditors?: {
      viewType: string;
      displayName: string;
      selector?: { filenamePattern?: string }[];
    }[];
    views?: Record<string, { id: string; name: string }[]>;
  };
}

export function readContributions(manifest: unknown): Contributions {
  const contributes = (manifest as ManifestShape).contributes ?? {};
  const configurations = Array.isArray(contributes.configuration)
    ? contributes.configuration
    : contributes.configuration
      ? [contributes.configuration]
      : [];
  const settingDefaults: Record<string, unknown> = {};
  for (const block of configurations) {
    for (const [key, schema] of Object.entries(block.properties ?? {})) {
      if ('default' in schema) settingDefaults[key] = schema.default;
    }
  }
  return {
    commands: contributes.commands ?? [],
    menus: contributes.menus ?? {},
    submenus: contributes.submenus ?? [],
    keybindings: contributes.keybindings ?? [],
    settingDefaults,
    customEditors: (contributes.customEditors ?? []).map((editor) => ({
      viewType: editor.viewType,
      displayName: editor.displayName,
      filenamePatterns: (editor.selector ?? [])
        .map((selector) => selector.filenamePattern)
        .filter((pattern): pattern is string => typeof pattern === 'string'),
    })),
    views: Object.entries(contributes.views ?? {}).flatMap(([container, views]) =>
      views.map((view) => ({ id: view.id, name: view.name, container })),
    ),
  };
}

/**
 * Commands the app does without. Make Original accepts all of a Proposed PDF's suggestions at
 * once; in the app that is done in Review, where each can be read first (KF D90).
 */
const NOT_IN_THE_APP: ReadonlySet<string> = new Set(['palimtex.makeProposedOriginal']);

/** The extension's contributions as the app shows them, in its menus and palette. */
export function appContributions(manifest: unknown): Contributions {
  const all = readContributions(manifest);
  const kept = ({ command }: { command?: string }) => !command || !NOT_IN_THE_APP.has(command);
  return {
    ...all,
    commands: all.commands.filter(kept),
    menus: Object.fromEntries(
      Object.entries(all.menus).map(([menu, items]) => [menu, items.filter(kept)]),
    ),
  };
}

/** The palette's label for a command: `Category: Title`, or the title alone. */
export function commandLabel(command: CommandContribution): string {
  return command.category ? `${command.category}: ${command.title}` : command.title;
}

/**
 * The items of a menu whose `when` holds, sorted the way VS Code sorts them: by group (the part
 * before `@`), then by the order after `@`; groups are returned in order for separators.
 */
export function menuGroups(
  items: MenuItemContribution[],
  holds: (when: string | undefined) => boolean,
): MenuItemContribution[][] {
  const groups = new Map<string, { order: number; item: MenuItemContribution }[]>();
  for (const item of items) {
    if (!holds(item.when)) continue;
    const [group = '', order = '0'] = (item.group ?? '').split('@');
    const list = groups.get(group) ?? [];
    list.push({ order: Number.parseFloat(order) || 0, item });
    groups.set(group, list);
  }
  const names = [...groups.keys()].sort((a, b) => {
    // VS Code puts `navigation` first and items without a group last.
    if (a === b) return 0;
    if (a === 'navigation') return -1;
    if (b === 'navigation') return 1;
    if (a === '') return 1;
    if (b === '') return -1;
    return a.localeCompare(b);
  });
  return names.map((name) =>
    groups
      .get(name)!
      .sort((x, y) => x.order - y.order)
      .map((entry) => entry.item),
  );
}
