/**
 * The accounts and keys people sign the built-in agent in with, for every window: one encrypted
 * file in the app's data, with the key to it in the system's own store (the Keychain on a Mac,
 * DPAPI on Windows). A sign-in is renewed while it is used and its old token stops working then,
 * so a window that changes one holds it until it is done, and the others wait. Where the system
 * cannot encrypt, sign-ins last until the app quits and nothing is written.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** A credential as its engine keeps it; only `type` is readable on disk. */
export type Secret = { type: string } & Record<string, unknown>;

export interface Cipher {
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

interface Turn {
  owner: object;
  end(): void;
}

export class SecretStore {
  private kept: Map<string, { type: string; data: string }> | undefined;
  /** Read or written since the app started; the only copy where nothing can be encrypted. */
  private readonly open = new Map<string, Secret>();
  private readonly turns = new Map<string, Promise<void>>();
  private readonly holding = new Map<string, Turn>();
  private readonly gone = new WeakSet<object>();

  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
    private readonly log: (line: string) => void,
  ) {}

  /** Who is signed in to what, without opening anything. */
  list(): { id: string; type: string }[] {
    const types = new Map([...this.saved()].map(([id, { type }]) => [id, type]));
    for (const [id, secret] of this.open) types.set(id, secret.type);
    return [...types].map(([id, type]) => ({ id, type }));
  }

  /** Undefined when there is none, or the system will not open it: the person signs in again. */
  async read(id: string): Promise<Secret | undefined> {
    const open = this.open.get(id);
    if (open) return open;
    const saved = this.saved().get(id);
    if (!saved) return undefined;
    try {
      const secret = JSON.parse(await this.cipher.decrypt(Buffer.from(saved.data, 'base64'))) as
        Secret | undefined;
      if (secret) this.open.set(id, secret);
      return secret;
    } catch (error) {
      this.log(`the sign-in for ${id} could not be opened: ${String(error)}`);
      return undefined;
    }
  }

  /** Hold one for changing: answers with it once nobody else does. `end` (or `release`) ends it. */
  async begin(owner: object, id: string): Promise<Secret | undefined> {
    const before = this.turns.get(id) ?? Promise.resolve();
    let end!: () => void;
    const mine = new Promise<void>((resolve) => (end = resolve));
    this.turns.set(
      id,
      before.then(() => mine),
    );
    await before;
    if (this.gone.has(owner)) {
      end();
      return undefined;
    }
    this.holding.set(id, { owner, end });
    return this.read(id);
  }

  /** Done changing it: the new one, `null` to forget it, or nothing when it stays. */
  async end(owner: object, id: string, next?: Secret | null): Promise<void> {
    const turn = this.holding.get(id);
    if (turn?.owner !== owner) throw new Error('This sign-in is not being changed.');
    try {
      if (next === null) {
        this.open.delete(id);
        if (this.saved().delete(id)) this.save();
      } else if (next) {
        this.open.set(id, next);
        await this.keep(id, next);
      }
    } finally {
      this.holding.delete(id);
      turn.end();
    }
  }

  private async keep(id: string, secret: Secret): Promise<void> {
    try {
      if (!(await this.cipher.available())) throw new Error('nothing to encrypt with');
      const data = await this.cipher.encrypt(JSON.stringify(secret));
      this.saved().set(id, { type: secret.type, data: data.toString('base64') });
      this.save();
    } catch (error) {
      this.log(`the sign-in for ${id} lasts until PalimTeX quits: ${String(error)}`);
    }
  }

  /** A window is gone: whatever it was changing stays as it was. */
  release(owner: object): void {
    this.gone.add(owner);
    for (const [id, turn] of this.holding) {
      if (turn.owner !== owner) continue;
      this.holding.delete(id);
      turn.end();
    }
  }

  private saved(): Map<string, { type: string; data: string }> {
    if (this.kept) return this.kept;
    this.kept = new Map();
    try {
      const file = JSON.parse(fs.readFileSync(this.file, 'utf8')) as {
        accounts?: Record<string, { type?: unknown; data?: unknown }>;
      };
      for (const [id, { type, data }] of Object.entries(file.accounts ?? {})) {
        if (typeof type === 'string' && typeof data === 'string') this.kept.set(id, { type, data });
      }
    } catch {
      // nobody signed in yet
    }
    return this.kept;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const draft = `${this.file}.${process.pid}.tmp`;
    const accounts = Object.fromEntries(this.saved());
    fs.writeFileSync(draft, JSON.stringify({ version: 1, accounts }, null, 2), { mode: 0o600 });
    fs.renameSync(draft, this.file);
  }
}
