import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentRequestPrompt } from '@palimtex/core';

/** How Send to Agent reaches the agent once its request is recorded (`palimtex.agentLaunch`). */
export type AgentLaunchMode = 'terminal' | 'clipboard' | 'none';

/** The terminal Send to Agent starts the agent in. */
export const AGENT_TERMINAL_NAME = 'PalimTeX agent';

/** The terminal each project's agent was started in, while it is open. */
const agentTerminals = new Map<string, vscode.Terminal>();

/** A word for a POSIX shell (and PowerShell): single-quoted, its single quotes escaped. */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function launchMode(): AgentLaunchMode {
  const mode = vscode.workspace.getConfiguration('palimtex').get<string>('agentLaunch');
  return mode === 'clipboard' || mode === 'none' ? mode : 'terminal';
}

/** The agent's terminal for the project, if it is still open. */
function openAgentTerminal(projectRoot: string): vscode.Terminal | undefined {
  const terminal = agentTerminals.get(projectRoot);
  if (terminal && vscode.window.terminals.includes(terminal) && !terminal.exitStatus) {
    return terminal;
  }
  agentTerminals.delete(projectRoot);
  return undefined;
}

/**
 * Reach the agent for a request just recorded (KF D31). `terminal` (default): a terminal named
 * "PalimTeX agent" in the project folder runs `palimtex.agentCommand` (default `claude`) with the
 * request's prompt; the project's agent terminal still open gets the prompt typed into it
 * instead. `clipboard`: the prompt is copied, for an agent running elsewhere. `none`: only the
 * request is recorded (`palimtex requests list --open` finds it). Says which it did.
 */
export async function launchAgentForRequest(
  projectRoot: string,
  requestId: string,
  itemCount: number,
): Promise<AgentLaunchMode> {
  const root = path.resolve(projectRoot);
  const prompt = agentRequestPrompt(requestId);
  const items = `${itemCount} item${itemCount === 1 ? '' : 's'}`;
  const mode = launchMode();
  if (mode === 'clipboard') {
    await vscode.env.clipboard.writeText(prompt);
    void vscode.window.showInformationMessage(
      `PalimTeX: sent ${items} as ${requestId}. The prompt is copied: paste it into your agent.`,
    );
  } else if (mode === 'none') {
    void vscode.window.showInformationMessage(
      `PalimTeX: sent ${items} as ${requestId}. An agent finds it with "palimtex requests list --open".`,
    );
  } else {
    const open = openAgentTerminal(root);
    if (open) {
      open.show(true);
      open.sendText(prompt);
    } else {
      const command =
        vscode.workspace.getConfiguration('palimtex').get<string>('agentCommand')?.trim() ||
        'claude';
      const terminal = vscode.window.createTerminal({ name: AGENT_TERMINAL_NAME, cwd: root });
      agentTerminals.set(root, terminal);
      terminal.show(true);
      terminal.sendText(`${command} ${shellWord(prompt)}`);
    }
    void vscode.window.showInformationMessage(
      `PalimTeX: sent ${items} as ${requestId} to the agent in the "${AGENT_TERMINAL_NAME}" terminal.`,
    );
  }
  return mode;
}
