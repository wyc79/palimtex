import { execFile } from 'node:child_process';

export interface DictationCommand {
  command: string;
  args: string[];
}

export interface DictationTriggerResult {
  ok: boolean;
  error?: string;
  hint?: string;
}

const MACOS_DICTATION_SCRIPT = [
  'tell application "System Events"',
  '  tell (first application process whose frontmost is true)',
  '    click (first menu item of menu "Edit" of menu bar 1 whose name starts with "Start Dictation")',
  '  end tell',
  'end tell',
].join('\n');

const WIN_DICTATION_PS =
  'Add-Type -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);" -Name W -Namespace K; [K.W]::keybd_event(0x5B,0,0,[UIntPtr]::Zero); [K.W]::keybd_event(0x48,0,0,[UIntPtr]::Zero); [K.W]::keybd_event(0x48,0,2,[UIntPtr]::Zero); [K.W]::keybd_event(0x5B,0,2,[UIntPtr]::Zero);';

/**
 * Return the OS command that starts native dictation for the focused control,
 * or `null` on platforms without a standard dictation shortcut.
 */
export function buildOsDictationCommand(platform: NodeJS.Platform): DictationCommand | null {
  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: ['-e', MACOS_DICTATION_SCRIPT],
    };
  }
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WIN_DICTATION_PS],
    };
  }
  return null;
}

function hintForPlatform(platform: NodeJS.Platform, app: string): string {
  if (platform === 'darwin') {
    return `macOS did not let ${app} start dictation. Press the microphone key, or Fn twice, yourself; or allow ${app} in System Settings > Privacy & Security > Accessibility, then press Dictate again.`;
  }
  if (platform === 'win32') {
    return 'Could not trigger Windows Voice Typing automatically. Press Win+H while the comment box is focused.';
  }
  return 'OS dictation has no standard trigger on this OS. Use your desktop environment dictation shortcut while the comment box is focused.';
}

/**
 * Trigger native OS dictation for the currently focused comment box. `app`: the program that asks
 * for it, by the name the system has for it.
 */
export function triggerOsDictation(
  platform: NodeJS.Platform = process.platform,
  app = 'VS Code',
): Promise<DictationTriggerResult> {
  const cmd = buildOsDictationCommand(platform);
  if (!cmd) {
    return Promise.resolve({
      ok: false,
      hint: hintForPlatform(platform, app),
    });
  }

  return new Promise((resolve) => {
    execFile(cmd.command, cmd.args, { timeout: 3000 }, (err, _stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          error: stderr?.trim() || err.message,
          hint: hintForPlatform(platform, app),
        });
        return;
      }
      resolve({ ok: true });
    });
  });
}
