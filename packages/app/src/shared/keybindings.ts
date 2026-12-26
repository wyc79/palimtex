/**
 * Keybindings written as VS Code writes them (`cmd+shift+z`, `ctrl+y`), resolved for the
 * platform the app runs on, and matched against key presses from the workbench or a webview.
 */
import type { KeybindingContribution } from './contributions.js';
import { PAPER_VIEWS } from './paper-views.js';
import { whenHolds, type ContextLookup } from './when.js';

export interface KeyPress {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface Keybinding {
  command: string;
  /** Normalized chord, e.g. `meta+shift+z`. */
  chord: string;
  when?: string;
  args?: unknown;
  /** The menu shows it (see `APP_KEYBINDINGS`). */
  inMenu?: boolean;
}

const MODIFIER_ORDER = ['ctrl', 'shift', 'alt', 'meta'] as const;

const KEY_NAMES: Record<string, string> = {
  arrowleft: 'left',
  arrowright: 'right',
  arrowup: 'up',
  arrowdown: 'down',
  ' ': 'space',
  esc: 'escape',
  return: 'enter',
  del: 'delete',
};

/** `cmd+Shift+Z` → `shift+meta+z` (modifiers in a fixed order, names lower-cased). */
export function normalizeChord(text: string, platform: NodeJS.Platform): string {
  const parts = text
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const mods = new Set<string>();
  let key = '';
  for (const part of parts) {
    if (part === 'cmd' || part === 'meta' || part === 'win' || part === 'super') mods.add('meta');
    else if (part === 'ctrl' || part === 'control') mods.add('ctrl');
    else if (part === 'alt' || part === 'option' || part === 'opt') mods.add('alt');
    else if (part === 'shift') mods.add('shift');
    else if (part === 'cmdorctrl' || part === 'mod')
      mods.add(platform === 'darwin' ? 'meta' : 'ctrl');
    else key = KEY_NAMES[part] ?? part;
  }
  return [...MODIFIER_ORDER.filter((mod) => mods.has(mod)), key].join('+');
}

/** The key a press names, independent of keyboard layout for letters and digits. */
function pressedKey(press: KeyPress): string {
  if (/^Key[A-Z]$/.test(press.code)) return press.code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(press.code)) return press.code.slice(5);
  const lower = press.key.toLowerCase();
  if (lower === '+') return 'plus';
  return KEY_NAMES[lower] ?? lower;
}

/** The letter a press types; where the alphabet is another one, the letter at that place. */
export function pressedLetter(press: KeyPress): string {
  const typed = press.key.toLowerCase();
  return /^[a-z]$/.test(typed) ? typed : pressedKey(press);
}

export function chordOf(press: KeyPress): string {
  const mods = new Set<string>();
  if (press.ctrlKey) mods.add('ctrl');
  if (press.shiftKey) mods.add('shift');
  if (press.altKey) mods.add('alt');
  if (press.metaKey) mods.add('meta');
  return [...MODIFIER_ORDER.filter((mod) => mods.has(mod)), pressedKey(press)].join('+');
}

/** The contributed keybindings for this platform (`mac`, `win`, `linux` override `key`). */
export function platformKeybindings(
  contributed: KeybindingContribution[],
  platform: NodeJS.Platform,
): Keybinding[] {
  const out: Keybinding[] = [];
  for (const binding of contributed) {
    const text =
      (platform === 'darwin' ? binding.mac : platform === 'win32' ? binding.win : binding.linux) ??
      binding.key;
    if (!text || text.includes(' ')) continue; // chords of two presses are not supported
    out.push({
      command: binding.command,
      chord: normalizeChord(text, platform),
      when: binding.when,
      args: binding.args,
    });
  }
  return out;
}

/** The binding a press runs: the last one registered whose `when` holds, as in VS Code. */
export function resolveKeybinding(
  bindings: Keybinding[],
  press: KeyPress,
  lookup: ContextLookup,
): Keybinding | undefined {
  const chord = chordOf(press);
  for (let i = bindings.length - 1; i >= 0; i--) {
    const binding = bindings[i]!;
    if (binding.chord === chord && whenHolds(binding.when, lookup)) return binding;
  }
  return undefined;
}

/** How a chord is shown in a menu or the palette on this platform (`⇧⌘Z`, `Ctrl+Shift+Z`). */
export function chordLabel(chord: string, platform: NodeJS.Platform): string {
  const parts = chord.split('+');
  const key = parts.pop() ?? '';
  const keyLabel = key.length === 1 ? key.toUpperCase() : key[0]!.toUpperCase() + key.slice(1);
  if (platform === 'darwin') {
    const symbols: Record<string, string> = { ctrl: '⌃', alt: '⌥', shift: '⇧', meta: '⌘' };
    const order = ['ctrl', 'alt', 'shift', 'meta'];
    return `${order
      .filter((mod) => parts.includes(mod))
      .map((mod) => symbols[mod])
      .join('')}${keyLabel}`;
  }
  const names: Record<string, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Win' };
  return [...parts.map((mod) => names[mod] ?? mod), keyLabel].join('+');
}

/** An Electron accelerator for a chord (`CmdOrCtrl` is not used: the chord is already resolved). */
export function chordAccelerator(chord: string, platform: NodeJS.Platform): string {
  const names: Record<string, string> = {
    ctrl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    meta: platform === 'darwin' ? 'Command' : 'Super',
    plus: 'Plus',
    space: 'Space',
    escape: 'Esc',
  };
  return chord
    .split('+')
    .map((part) => names[part] ?? (part.length === 1 ? part.toUpperCase() : part))
    .join('+');
}

/**
 * The app's own shortcuts, before the extension's (which win where their `when` holds). The left
 * side is ⇧⌘E, not ⌘B: ⌘B is Document View's bold, and as the left side's toggle it hid the list
 * whenever the list had focus, leaving no way to find a file (KF D54).
 *
 * `inMenu`: the menu shows it beside its command (main/menu.ts) and the window runs it. macOS
 * gives the menu every press the page leaves, also of these: one pressed in a view, which can
 * only pass it on, is the menu's there, or it would run twice (KF D133).
 */
export const APP_KEYBINDINGS: readonly Omit<Keybinding & { key: string }, 'chord'>[] = [
  { key: 'cmdorctrl+shift+e', command: 'workbench.action.toggleSidebarVisibility', inMenu: true },
  { key: 'cmdorctrl+alt+b', command: 'workbench.action.toggleAuxiliaryBar', inMenu: true },
  { key: 'cmdorctrl+l', command: 'palimtex.app.toggleAgent', inMenu: true },
  { key: 'cmdorctrl+j', command: 'workbench.action.terminal.toggleTerminal', inMenu: true },
  { key: 'cmdorctrl+r', command: 'palimtex.refresh', inMenu: true },
  { key: 'cmdorctrl+f', command: 'actions.find', inMenu: true },
  { key: 'cmdorctrl+g', command: 'palimtex.app.findNext', inMenu: true },
  { key: 'cmdorctrl+shift+g', command: 'palimtex.app.findPrevious', inMenu: true },
  { key: 'f3', command: 'palimtex.app.findNext' },
  { key: 'shift+f3', command: 'palimtex.app.findPrevious' },
  ...PAPER_VIEWS.map(({ key, command }) => ({ key, command, inMenu: true })),
  // Typora's key for the same.
  {
    key: 'cmdorctrl+/',
    command: 'palimtex.app.plainNotes',
    when: 'editorLangId == markdown',
  },
  { key: 'ctrl+tab', command: 'workbench.action.nextEditor' },
  { key: 'ctrl+shift+tab', command: 'workbench.action.previousEditor' },
];

/** The app's own shortcuts as chords for a platform. */
export function appKeybindings(platform: NodeJS.Platform): Keybinding[] {
  return APP_KEYBINDINGS.map((binding) => ({
    command: binding.command,
    chord: normalizeChord(binding.key, platform),
    when: binding.when,
    inMenu: binding.inMenu,
  }));
}
