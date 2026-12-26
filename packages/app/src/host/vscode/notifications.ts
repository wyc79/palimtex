/**
 * Messages, progress and output channels. A message is a notification in the workbench; a
 * modal message is a native dialog from the main process (as VS Code shows one on macOS).
 */
import {
  MainMethods,
  WorkbenchMethods,
  type MessageParams,
  type Severity,
  type UriDto,
} from '../../shared/protocol.js';
import { freshId, runtime } from './runtime.js';
import {
  CancellationTokenSource,
  EventEmitter,
  ProgressLocation,
  type CancellationToken,
} from './types.js';

export interface MessageItem {
  title: string;
  isCloseAffordance?: boolean;
}

export interface MessageOptions {
  modal?: boolean;
  detail?: string;
  /** The app's own: the message goes once nothing in this file is unsaved. */
  unsaved?: UriDto;
}

/** `showInformationMessage(message, ...items)` or `(message, options, ...items)`. */
export async function showMessage(
  severity: Severity,
  message: string,
  rest: unknown[],
): Promise<string | MessageItem | undefined> {
  let options: MessageOptions = {};
  let items = rest;
  const first = rest[0];
  if (first && typeof first === 'object' && !('title' in first)) {
    options = first as MessageOptions;
    items = rest.slice(1);
  }
  const typed = items.filter(
    (item): item is string | MessageItem =>
      typeof item === 'string' || (typeof item === 'object' && item !== null),
  );
  const params: MessageParams = {
    severity,
    message,
    detail: options.detail,
    items: typed.map((item) => (typeof item === 'string' ? item : item.title)),
    modal: options.modal ?? false,
    unsaved: options.unsaved,
  };
  const index = options.modal
    ? await runtime().main.request<number | undefined>(MainMethods.messageBox, params)
    : await runtime().workbench.request<number | undefined>(WorkbenchMethods.showMessage, params);
  return typeof index === 'number' ? typed[index] : undefined;
}

export interface Progress {
  report(value: { message?: string; increment?: number }): void;
}

const progressSources = new Map<string, CancellationTokenSource>();

export function cancelProgress(id: string): void {
  progressSources.get(id)?.cancel();
}

/** `window.withProgress`: a notification with a message, a bar, and Cancel when cancellable. */
export async function withProgress<R>(
  options: {
    location: ProgressLocation | { viewId: string };
    title?: string;
    cancellable?: boolean;
  },
  task: (progress: Progress, token: CancellationToken) => PromiseLike<R>,
): Promise<R> {
  const id = freshId('pg');
  const source = new CancellationTokenSource();
  progressSources.set(id, source);
  const { workbench } = runtime();
  workbench.notify(WorkbenchMethods.progressStart, {
    id,
    title: options.title,
    cancellable: options.cancellable ?? false,
  });
  try {
    return await task(
      {
        report: (value) => workbench.notify(WorkbenchMethods.progressReport, { id, ...value }),
      },
      source.token,
    );
  } finally {
    progressSources.delete(id);
    source.dispose();
    workbench.notify(WorkbenchMethods.progressEnd, { id });
  }
}

export class OutputChannelImpl {
  private disposed = false;
  readonly logLevel = 2;
  readonly onDidChangeLogLevel = new EventEmitter<number>().event;

  constructor(readonly name: string) {}

  append(value: string): void {
    if (!this.disposed)
      runtime().workbench.notify(WorkbenchMethods.outputAppend, { name: this.name, text: value });
  }

  appendLine(value: string): void {
    this.append(`${value}\n`);
  }

  replace(value: string): void {
    if (!this.disposed)
      runtime().workbench.notify(WorkbenchMethods.outputReplace, { name: this.name, text: value });
  }

  clear(): void {
    this.replace('');
  }

  show(columnOrPreserveFocus?: unknown, preserveFocus?: boolean): void {
    const keep =
      typeof columnOrPreserveFocus === 'boolean' ? columnOrPreserveFocus : (preserveFocus ?? false);
    if (!this.disposed)
      runtime().workbench.notify(WorkbenchMethods.outputShow, {
        name: this.name,
        preserveFocus: keep,
      });
  }

  hide(): void {
    // The output panel stays where the person put it.
  }

  dispose(): void {
    this.disposed = true;
  }

  // LogOutputChannel methods, for an extension that asks for `{ log: true }`.
  trace(message: string): void {
    this.appendLine(`[trace] ${message}`);
  }
  debug(message: string): void {
    this.appendLine(`[debug] ${message}`);
  }
  info(message: string): void {
    this.appendLine(`[info] ${message}`);
  }
  warn(message: string): void {
    this.appendLine(`[warning] ${message}`);
  }
  error(message: string | Error): void {
    this.appendLine(`[error] ${message instanceof Error ? message.message : message}`);
  }
}
