import * as vscode from 'vscode';
import { type ChosenColors, colorsStyle, readColors } from '@palimtex/core';
import type { ColorsMessage } from '@palimtex/webview-doc';

/** The person's own colours of changes, comments and to-dos (KF D132): never a paper's setting. */
const SETTING = 'colors';

export function chosenColors(): ChosenColors {
  const { globalValue } = vscode.workspace.getConfiguration('palimtex').inspect(SETTING) ?? {};
  return readColors(globalValue);
}

/** Save the colours the person chose; the usual ones are not kept. */
export async function saveColors(colors: ChosenColors): Promise<void> {
  const chosen = readColors(colors);
  await vscode.workspace
    .getConfiguration('palimtex')
    .update(
      SETTING,
      Object.keys(chosen).length > 0 ? chosen : undefined,
      vscode.ConfigurationTarget.Global,
    );
}

/** The `html` element's attribute with the chosen colours, for a page being made. */
export function colorsAttribute(): string {
  const style = colorsStyle(chosenColors());
  return style ? ` style="${style}"` : '';
}

const pages = new Set<vscode.Webview>();
let listening: vscode.Disposable | undefined;

/** Tell an open page each time the person changes a colour. */
export function keepColors(page: Pick<vscode.WebviewPanel, 'webview' | 'onDidDispose'>): void {
  const { webview } = page;
  pages.add(webview);
  page.onDidDispose(() => {
    pages.delete(webview);
    if (pages.size > 0) return;
    listening?.dispose();
    listening = undefined;
  });
  listening ??= vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration(`palimtex.${SETTING}`)) return;
    const message: ColorsMessage = { type: 'colors.set', colors: chosenColors() };
    for (const page of pages) void page.postMessage(message);
  });
}
