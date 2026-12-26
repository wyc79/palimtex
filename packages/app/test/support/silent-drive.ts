/**
 * A drive on which the system tells nothing of a changed file, as a network drive can be (KF D130):
 * `fs.watch` answers, and stays silent until a test says that the system told. Imported before what
 * watches; put back with `hearAgain`.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';

type Listener = (event: string, name: string) => void;

const own = fs.watch;
const listeners = new Map<object, { target: string; listener: Listener }>();

fs.watch = ((target: fs.PathLike, ...rest: unknown[]) => {
  const watcher = Object.assign(new EventEmitter(), {
    close: () => void listeners.delete(watcher),
    ref: () => watcher,
    unref: () => watcher,
  });
  const listener = rest.find((item) => typeof item === 'function') as Listener | undefined;
  if (listener) listeners.set(watcher, { target: path.resolve(String(target)), listener });
  return watcher;
}) as unknown as typeof fs.watch;
syncBuiltinESMExports();

/** The system tells everybody who watches this file, or its folder, that it changed. */
export function systemTells(file: string): void {
  for (const { target, listener } of [...listeners.values()]) {
    if (target === file || target === path.dirname(file)) listener('change', path.basename(file));
  }
}

export function hearAgain(): void {
  fs.watch = own;
  syncBuiltinESMExports();
}
