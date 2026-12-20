import * as path from 'node:path';
import * as vscode from 'vscode';
import { agentRequestPrompt, type TakenBack } from '@palimtex/core';

/**
 * How Send to Agent reaches the agent once its request is recorded (`palimtex.agentLaunch`).
 * `app` is the desktop app's own chat, its default; VS Code does not offer it.
 */
export type AgentLaunchMode = 'claudeCode' | 'app' | 'terminal' | 'clipboard' | 'none';

/** The terminal Send to Agent starts the agent in. */
export const AGENT_TERMINAL_NAME = 'PalimTeX agent';

/** The Claude Code extension, and its command that opens a chat (KF D53). */
const CLAUDE_CODE_EXTENSION = 'anthropic.claude-code';
const CLAUDE_CODE_OPEN_CHAT = 'claude-vscode.editor.open';

/** Which chat a request goes to, when the person chose one in Send to Agent's list (KF D101). */
export type RequestChat = 'current' | 'new';

/** The desktop app's command that gives a request to its Agent tab (KF D60). */
const APP_SEND_TO_AGENT = 'palimtex.app.sendToAgent';
/** Whether that tab's agent can take one, the person told why not (KF D106). */
const APP_AGENT_READY = 'palimtex.app.agentReady';
/** Tells it what was taken back, so that it does not send it. */
const APP_TAKEN_BACK = 'palimtex.app.takenBack';

/** The terminal each project's agent was started in, while it is open. */
const agentTerminals = new Map<string, vscode.Terminal>();

/** A word for a POSIX shell (and PowerShell): single-quoted, its single quotes escaped. */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function launchMode(): AgentLaunchMode {
  const mode = vscode.workspace.getConfiguration('palimtex').get<string>('agentLaunch');
  return mode === 'app' || mode === 'terminal' || mode === 'clipboard' || mode === 'none'
    ? mode
    : 'claudeCode';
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
 * The chat a request would go to now, for Send to Agent's list to offer the other one; undefined
 * where there is no such choice: a new chat each time (Claude Code), or none.
 */
export function usualChat(projectRoot: string): RequestChat | undefined {
  const mode = launchMode();
  if (mode === 'app') {
    const rounds = vscode.workspace.getConfiguration('palimtex').get<string>('app.agentRounds');
    return rounds === 'new' ? 'new' : 'current';
  }
  return mode === 'terminal' && openAgentTerminal(path.resolve(projectRoot))
    ? 'current'
    : undefined;
}

/**
 * Open a new Claude Code chat in this window, where the person keeps Claude Code (side bar or
 * editor tab), with the request's prompt in its box: Claude Code leaves sending it to the person.
 * The chat starts in the window's first folder, so the prompt names the project's folder when
 * that is elsewhere. Not opened: with the reason when Claude Code is installed but could not
 * open one, without one when it is not installed.
 */
async function openClaudeCodeChat(
  root: string,
  requestId: string,
): Promise<{ opened: true } | { opened: false; problem?: string }> {
  const extension = vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);
  if (!extension) return { opened: false };
  const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const prompt =
    first !== undefined && path.resolve(first) === root
      ? agentRequestPrompt(requestId)
      : agentRequestPrompt(requestId, root);
  try {
    if (!extension.isActive) await extension.activate();
    // A new session (no id), the text for its box, then column, group and full-editor left to
    // Claude Code, which opens it where the person keeps it without changing that choice.
    await vscode.commands.executeCommand(
      CLAUDE_CODE_OPEN_CHAT,
      undefined,
      prompt,
      undefined,
      undefined,
      undefined,
      { programmatic: 'honor-preferred-location' },
    );
    return { opened: true };
  } catch (err) {
    return { opened: false, problem: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Whether a send can reach an agent, asked before anything is recorded (KF D106): the desktop
 * app's own agent needs an account, and the app says itself what is missing. Any other agent is
 * started by the send.
 */
export async function canSendToAgent(projectRoot: string): Promise<boolean> {
  if (launchMode() !== 'app') return true;
  try {
    return (await vscode.commands.executeCommand(APP_AGENT_READY, { projectRoot })) !== false;
  } catch {
    return true; // no such tab (VS Code): the agent starts in the terminal
  }
}

/** Requests the person took comments back from: what the Agent tab still holds goes with them. */
export async function tellTakenBack(
  projectRoot: string,
  taken: readonly TakenBack[],
): Promise<void> {
  if (launchMode() !== 'app') return;
  const requests = taken.map(({ requestId, left }) => ({ id: requestId, items: left }));
  try {
    await vscode.commands.executeCommand(APP_TAKEN_BACK, { projectRoot, requests });
  } catch {
    // no such tab: the review is all there is to change
  }
}

/** Give the request to the desktop app's Agent tab; false where there is none (VS Code). */
async function sendToAppChat(
  projectRoot: string,
  requestId: string,
  itemCount: number,
  chat: RequestChat | undefined,
): Promise<boolean> {
  try {
    return (
      (await vscode.commands.executeCommand(APP_SEND_TO_AGENT, {
        projectRoot,
        requestId,
        itemCount,
        ...(chat ? { chat } : {}),
      })) === true
    );
  } catch {
    return false;
  }
}

/**
 * Reach the agent for a request just recorded (KF D31, D53). `claudeCode` (default): a new
 * Claude Code chat in this window with the request's prompt in its box, for the person to send;
 * without the Claude Code extension, or when it cannot open a chat, the terminal instead.
 * `app` (the desktop app's default): its Agent tab, which sends the request itself and shows it;
 * the terminal where there is no such tab. `terminal`: a terminal named "PalimTeX agent" in the project folder runs
 * `palimtex.agentCommand` (default `claude`) with the request's prompt; the project's agent
 * terminal still open gets the prompt typed into it instead, unless `chat` is `new`. `clipboard`: the prompt is copied,
 * for an agent running elsewhere. `none`: only the request is recorded (`palimtex requests list
 * --open` finds it). Says which it did, and returns it.
 */
export async function launchAgentForRequest(
  projectRoot: string,
  requestId: string,
  itemCount: number,
  chat?: RequestChat,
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
    return mode;
  }
  if (mode === 'none') {
    void vscode.window.showInformationMessage(
      `PalimTeX: sent ${items} as ${requestId}. An agent finds it with "palimtex requests list --open".`,
    );
    return mode;
  }
  if (mode === 'app' && (await sendToAppChat(root, requestId, itemCount, chat))) return mode;
  let why = '';
  if (mode === 'claudeCode') {
    const claude = await openClaudeCodeChat(root, requestId);
    if (claude.opened) {
      void vscode.window.showInformationMessage(
        `PalimTeX: sent ${items} as ${requestId} to a new Claude Code chat. Press Enter there to send it to the agent.`,
      );
      return mode;
    }
    if (claude.problem)
      why = ` Claude Code could not open a chat: ${claude.problem.replace(/\.$/, '')}.`;
  }
  const open = chat === 'new' ? undefined : openAgentTerminal(root);
  if (open) {
    open.show(true);
    open.sendText(prompt);
  } else {
    const command =
      vscode.workspace.getConfiguration('palimtex').get<string>('agentCommand')?.trim() || 'claude';
    const terminal = vscode.window.createTerminal({ name: AGENT_TERMINAL_NAME, cwd: root });
    agentTerminals.set(root, terminal);
    terminal.show(true);
    terminal.sendText(`${command} ${shellWord(prompt)}`);
  }
  void vscode.window.showInformationMessage(
    `PalimTeX: sent ${items} as ${requestId} to the agent in the "${AGENT_TERMINAL_NAME}" terminal.${why}`,
  );
  return 'terminal';
}
