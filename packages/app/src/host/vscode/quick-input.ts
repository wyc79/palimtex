/**
 * Quick picks and input boxes, shown by the workbench at the top of the window. One is visible
 * at a time: showing another hides the current one, as in VS Code.
 */
import {
  WorkbenchMethods,
  type QuickInputEvent,
  type QuickInputState,
  type QuickItemDto,
  type Severity,
} from '../../shared/protocol.js';
import { freshId, runtime } from './runtime.js';
import {
  EventEmitter,
  QuickInputButtons,
  QuickPickItemKind,
  type CancellationToken,
} from './types.js';

export interface QuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  kind?: QuickPickItemKind;
  picked?: boolean;
  alwaysShow?: boolean;
}

export interface QuickInputButton {
  iconPath?: unknown;
  tooltip?: string;
}

interface Shown {
  handle(event: QuickInputEvent): void;
  hideSilently(): void;
}

let visible: { id: string; input: Shown } | undefined;

export function routeQuickInputEvent(event: QuickInputEvent): void {
  if (visible?.id === event.id) visible.input.handle(event);
}

function itemDto(item: QuickPickItem | string): QuickItemDto {
  if (typeof item === 'string') return { label: item };
  return {
    label: item.label,
    description: item.description,
    detail: item.detail,
    separator: item.kind === QuickPickItemKind.Separator,
    picked: item.picked,
    alwaysShow: item.alwaysShow,
  };
}

abstract class QuickInputBase implements Shown {
  readonly id = freshId('qi');
  protected isVisible = false;
  protected readonly hideEmitter = new EventEmitter<void>();
  readonly onDidHide = this.hideEmitter.event;
  title: string | undefined;
  step: number | undefined;
  totalSteps: number | undefined;
  enabled = true;
  busy = false;
  ignoreFocusOut = false;

  protected abstract state(): QuickInputState;
  abstract handle(event: QuickInputEvent): void;

  show(): void {
    if (visible && visible.id !== this.id) visible.input.hideSilently();
    visible = { id: this.id, input: this };
    this.isVisible = true;
    runtime().workbench.notify(WorkbenchMethods.quickInputShow, this.state());
  }

  /** Push the current state to the workbench while shown. */
  protected update(): void {
    if (this.isVisible) runtime().workbench.notify(WorkbenchMethods.quickInputShow, this.state());
  }

  hide(): void {
    if (!this.isVisible) return;
    runtime().workbench.notify(WorkbenchMethods.quickInputHide, { id: this.id });
    this.hidden();
  }

  /** Another quick input replaced this one. */
  hideSilently(): void {
    this.hidden();
  }

  protected hidden(): void {
    if (!this.isVisible) return;
    this.isVisible = false;
    if (visible?.id === this.id) visible = undefined;
    this.hideEmitter.fire();
  }

  dispose(): void {
    this.hide();
    this.hideEmitter.dispose();
  }
}

export class QuickPickImpl<T extends QuickPickItem> extends QuickInputBase {
  private itemsValue: readonly T[] = [];
  private activeValue: readonly T[] = [];
  private selectedValue: readonly T[] = [];
  private valueValue = '';
  placeholder: string | undefined;
  canSelectMany = false;
  matchOnDescription = false;
  matchOnDetail = false;
  keepScrollPosition = false;
  sortByLabel = true;
  buttons: readonly QuickInputButton[] = [];
  private readonly acceptEmitter = new EventEmitter<void>();
  private readonly valueEmitter = new EventEmitter<string>();
  private readonly activeEmitter = new EventEmitter<readonly T[]>();
  private readonly selectionEmitter = new EventEmitter<readonly T[]>();
  private readonly buttonEmitter = new EventEmitter<QuickInputButton>();
  readonly onDidAccept = this.acceptEmitter.event;
  readonly onDidChangeValue = this.valueEmitter.event;
  readonly onDidChangeActive = this.activeEmitter.event;
  readonly onDidChangeSelection = this.selectionEmitter.event;
  readonly onDidTriggerButton = this.buttonEmitter.event;

  get items(): readonly T[] {
    return this.itemsValue;
  }
  set items(value: readonly T[]) {
    this.itemsValue = value;
    this.update();
  }
  get activeItems(): readonly T[] {
    return this.activeValue;
  }
  set activeItems(value: readonly T[]) {
    this.activeValue = value;
    this.update();
  }
  get selectedItems(): readonly T[] {
    return this.selectedValue;
  }
  set selectedItems(value: readonly T[]) {
    this.selectedValue = value;
    this.update();
  }
  get value(): string {
    return this.valueValue;
  }
  set value(value: string) {
    this.valueValue = value;
    this.update();
  }

  override show(): void {
    super.show();
  }

  protected state(): QuickInputState {
    const index = (item: T) => this.itemsValue.indexOf(item);
    return {
      id: this.id,
      kind: 'pick',
      title: this.title,
      placeholder: this.placeholder,
      value: this.valueValue,
      items: this.itemsValue.map(itemDto),
      canPickMany: this.canSelectMany,
      matchOnDescription: this.matchOnDescription,
      matchOnDetail: this.matchOnDetail,
      buttons: this.buttons.map((button) => ({
        back: button === QuickInputButtons.Back,
        tooltip: button.tooltip,
      })),
      activeIndexes: this.activeValue.map(index).filter((i) => i >= 0),
      selectedIndexes: (this.canSelectMany
        ? this.selectedValue.length > 0
          ? this.selectedValue
          : this.itemsValue.filter((item) => item.picked)
        : this.selectedValue
      )
        .map(index)
        .filter((i) => i >= 0),
      busy: this.busy,
      enabled: this.enabled,
      ignoreFocusOut: this.ignoreFocusOut,
    };
  }

  handle(event: QuickInputEvent): void {
    const pick = (indexes: number[]) =>
      indexes.map((i) => this.itemsValue[i]).filter((item): item is T => item !== undefined);
    switch (event.type) {
      case 'value':
        this.valueValue = event.value;
        this.valueEmitter.fire(event.value);
        break;
      case 'active':
        this.activeValue = pick(event.active);
        this.activeEmitter.fire(this.activeValue);
        break;
      case 'selection':
        this.selectedValue = pick(event.selected);
        this.selectionEmitter.fire(this.selectedValue);
        break;
      case 'accept':
        this.valueValue = event.value;
        this.selectedValue = pick(event.selected);
        if (!this.canSelectMany) this.activeValue = this.selectedValue;
        this.selectionEmitter.fire(this.selectedValue);
        this.acceptEmitter.fire();
        break;
      case 'button': {
        const button = this.buttons[event.button];
        if (button) this.buttonEmitter.fire(button);
        break;
      }
      case 'hide':
        this.hidden();
        break;
    }
  }
}

export class InputBoxImpl extends QuickInputBase {
  value = '';
  placeholder: string | undefined;
  prompt: string | undefined;
  password = false;
  validationMessage: string | { message: string; severity: number } | undefined;
  private readonly acceptEmitter = new EventEmitter<void>();
  private readonly valueEmitter = new EventEmitter<string>();
  readonly onDidAccept = this.acceptEmitter.event;
  readonly onDidChangeValue = this.valueEmitter.event;
  readonly onDidTriggerButton = new EventEmitter<QuickInputButton>().event;
  buttons: readonly QuickInputButton[] = [];

  setValidation(message: string | { message: string; severity: number } | undefined): void {
    this.validationMessage = message;
    this.update();
  }

  protected state(): QuickInputState {
    const message =
      typeof this.validationMessage === 'string'
        ? this.validationMessage
        : this.validationMessage?.message;
    const severity: Severity | undefined =
      typeof this.validationMessage === 'object'
        ? this.validationMessage.severity === 1
          ? 'info'
          : this.validationMessage.severity === 2
            ? 'warning'
            : 'error'
        : message
          ? 'error'
          : undefined;
    return {
      id: this.id,
      kind: 'input',
      title: this.title,
      placeholder: this.placeholder,
      prompt: this.prompt,
      value: this.value,
      password: this.password,
      validationMessage: message || undefined,
      validationSeverity: severity,
      busy: this.busy,
      enabled: this.enabled,
      ignoreFocusOut: this.ignoreFocusOut,
    };
  }

  handle(event: QuickInputEvent): void {
    if (event.type === 'value') {
      this.value = event.value;
      this.valueEmitter.fire(event.value);
    } else if (event.type === 'accept') {
      this.value = event.value;
      this.acceptEmitter.fire();
    } else if (event.type === 'hide') {
      this.hidden();
    }
  }
}

export interface QuickPickOptions {
  title?: string;
  placeHolder?: string;
  canPickMany?: boolean;
  ignoreFocusOut?: boolean;
  matchOnDescription?: boolean;
  matchOnDetail?: boolean;
}

/** `window.showQuickPick`. */
export async function showQuickPick<T extends QuickPickItem | string>(
  items: readonly T[] | PromiseLike<readonly T[]>,
  options: QuickPickOptions = {},
  token?: CancellationToken,
): Promise<T | T[] | undefined> {
  const pick = new QuickPickImpl<QuickPickItem & { original: T }>();
  pick.title = options.title;
  pick.placeholder = options.placeHolder;
  pick.canSelectMany = options.canPickMany ?? false;
  pick.ignoreFocusOut = options.ignoreFocusOut ?? false;
  pick.matchOnDescription = options.matchOnDescription ?? false;
  pick.matchOnDetail = options.matchOnDetail ?? false;
  pick.busy = true;
  pick.show();
  const resolved = await items;
  pick.busy = false; // sent with the items
  pick.items = resolved.map((item) =>
    typeof item === 'string'
      ? { label: item, original: item }
      : { ...(item as QuickPickItem), original: item },
  );
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: T | T[] | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
      pick.dispose();
    };
    pick.onDidAccept(() => {
      const chosen = pick.selectedItems.map((item) => item.original);
      finish(pick.canSelectMany ? chosen : chosen[0]);
    });
    pick.onDidHide(() => finish(undefined));
    token?.onCancellationRequested(() => finish(undefined));
  });
}

export interface InputBoxOptions {
  title?: string;
  value?: string;
  valueSelection?: [number, number];
  prompt?: string;
  placeHolder?: string;
  password?: boolean;
  ignoreFocusOut?: boolean;
  validateInput?(
    value: string,
  ):
    | string
    | { message: string; severity: number }
    | undefined
    | null
    | PromiseLike<string | { message: string; severity: number } | undefined | null>;
}

/** `window.showInputBox`: resolves with the text, or undefined when dismissed. */
export function showInputBox(
  options: InputBoxOptions = {},
  token?: CancellationToken,
): Promise<string | undefined> {
  const box = new InputBoxImpl();
  box.title = options.title;
  box.value = options.value ?? '';
  box.prompt = options.prompt;
  box.placeholder = options.placeHolder;
  box.password = options.password ?? false;
  box.ignoreFocusOut = options.ignoreFocusOut ?? false;
  let validation = 0;
  const validate = async (value: string): Promise<boolean> => {
    if (!options.validateInput) return true;
    const run = ++validation;
    const result = await options.validateInput(value);
    if (run !== validation) return false;
    const message = result ?? undefined;
    box.setValidation(message || undefined);
    const severity = typeof message === 'object' ? message.severity : 3;
    return !message || severity < 3;
  };
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
      box.dispose();
    };
    box.onDidChangeValue((value) => void validate(value));
    box.onDidAccept(() => {
      const value = box.value;
      void validate(value).then((ok) => {
        if (ok) finish(value);
      });
    });
    box.onDidHide(() => finish(undefined));
    token?.onCancellationRequested(() => finish(undefined));
    box.show();
    void validate(box.value);
  });
}
