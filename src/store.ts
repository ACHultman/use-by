import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { KINDS, UserError, type CheckRecord, type Item, type Kind } from "./model.js";

/**
 * The local store: every tracked item in one JSON file. The CLI, the MCP
 * server and the dashboard are separate processes that share it, so every
 * change is a read-modify-write under a cross-process lock, written to a
 * temporary file and renamed into place.
 */

interface StoreFile {
  version: 1;
  items: Item[];
}

/** An error whose message is safe and useful to show as is. */
export class StoreError extends UserError {
  override name = "StoreError";
  readonly #path: string | undefined;

  /** `path`, when given, is the part of the message a person may see and a model may not. */
  constructor(message: string, path?: string) {
    super(message);
    this.#path = path;
  }

  /** The same sentence without the path, which has a home directory and a user name in it. */
  get withoutPath(): string {
    return this.#path === undefined ? this.message : this.message.replaceAll(this.#path, "its data directory");
  }
}

class LostLock extends StoreError {}

export const MAX_ITEMS = 500;

/** A lock older than this was left behind by a process that died holding it. A write takes milliseconds. */
const LOCK_STALE_MS = 5000;
/** Longer than the stale window, so a waiter outlasts a dead process's lock instead of giving up on it. */
const LOCK_WAIT_MS = 10_000;

/**
 * Where the store lives: $USE_BY_DATA_DIR if set, otherwise
 * $XDG_DATA_HOME/use-by, %LOCALAPPDATA%\use-by on Windows, and
 * ~/.local/share/use-by everywhere else.
 *
 * A leading "~" in the variable is expanded, because MCP client configs pass
 * env values through without a shell. A relative path is refused, and a
 * relative XDG_DATA_HOME is ignored as the XDG spec requires: a server's
 * working directory is whatever the client happened to start it in.
 */
export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const explicit = env.USE_BY_DATA_DIR;
  if (explicit) {
    if (explicit === "~") return home;
    if (explicit.startsWith("~/") || (platform === "win32" && explicit.startsWith("~\\"))) {
      return join(home, explicit.slice(2));
    }
    if (!isAbsolute(explicit)) {
      throw new UserError(`USE_BY_DATA_DIR is "${explicit}". It has to be an absolute path, or start with ~/.`);
    }
    return explicit;
  }
  const xdg = env.XDG_DATA_HOME;
  const base =
    xdg && isAbsolute(xdg)
      ? xdg
      : platform === "win32" && env.LOCALAPPDATA
        ? env.LOCALAPPDATA
        : join(home, ".local", "share");
  return join(base, "use-by");
}

const isString = (v: unknown): v is string => typeof v === "string";
const isNullOrString = (v: unknown): v is string | null => v === null || typeof v === "string";

function isCheck(value: unknown): value is CheckRecord | null {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    isString(c.at) &&
    typeof c.ok === "boolean" &&
    isString(c.summary) &&
    Array.isArray(c.problems) &&
    c.problems.every(isString) &&
    isNullOrString(c.error)
  );
}

function isItem(value: unknown): value is Item {
  if (typeof value !== "object" || value === null) return false;
  const i = value as Record<string, unknown>;
  return (
    isString(i.id) &&
    isString(i.kind) &&
    (KINDS as readonly string[]).includes(i.kind) &&
    isString(i.target) &&
    isString(i.label) &&
    isNullOrString(i.expires) &&
    (i.expires === null || !Number.isNaN(Date.parse(i.expires))) &&
    Number.isInteger(i.leadDays) &&
    isString(i.consequence) &&
    isString(i.createdAt) &&
    isCheck(i.check) &&
    isNullOrString(i.verifiedAt)
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** What the three faces need from a store. The file store and the in-memory one both provide it. */
export interface ItemStore {
  /** Every item, in the order it was added. */
  list(): Promise<Item[]>;
  /**
   * The only way to change anything: read the current items, return the new
   * list and a result, all under the lock. Throw a UserError to change nothing.
   */
  transact<T>(change: (items: Item[]) => { items: Item[]; result: T }): Promise<T>;
  /** A word for where this is, for messages. */
  readonly where: string;
}

/** Holds items for one run. `check --config` uses it: the file is the list, and nothing is kept. */
export class MemoryStore implements ItemStore {
  readonly where = "memory";
  #items: Item[];
  constructor(items: Item[] = []) {
    this.#items = items;
  }
  list(): Promise<Item[]> {
    return Promise.resolve(structuredClone(this.#items));
  }
  transact<T>(change: (items: Item[]) => { items: Item[]; result: T }): Promise<T> {
    try {
      const { items, result } = change(structuredClone(this.#items));
      this.#items = items;
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

export class FileStore implements ItemStore {
  readonly file: string;
  readonly #lock: string;
  /** The name in the lock file while this instance holds it. */
  #owner: string | null = null;

  readonly #staleMs: number;
  readonly #waitMs: number;

  constructor(
    readonly dir: string,
    timing: { staleMs?: number; waitMs?: number } = {},
  ) {
    this.file = join(dir, "items.json");
    this.#lock = `${this.file}.lock`;
    this.#staleMs = timing.staleMs ?? LOCK_STALE_MS;
    this.#waitMs = timing.waitMs ?? LOCK_WAIT_MS;
  }

  get where(): string {
    return this.file;
  }

  async list(): Promise<Item[]> {
    return (await this.#read()).items;
  }

  async transact<T>(change: (items: Item[]) => { items: Item[]; result: T }): Promise<T> {
    // A change is a function of what is in the file, so one that lost its
    // lock before writing can simply be done again from the start.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#once(change);
      } catch (error) {
        if (!(error instanceof LostLock) || attempt >= 3) throw error;
      }
    }
  }

  #once<T>(change: (items: Item[]) => { items: Item[]; result: T }): Promise<T> {
    return this.#exclusive(async () => {
      const data = await this.#read();
      const { items, result } = change(data.items);
      if (items.length > MAX_ITEMS) {
        throw new StoreError(`That would make more than ${MAX_ITEMS} items, which is the limit. Remove some first.`);
      }
      // Nothing changed, nothing to write. Callers return the same array for a no-op.
      if (items !== data.items) await this.#write({ version: 1, items });
      return result;
    });
  }

  async #read(): Promise<StoreFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (codeOf(error) === "ENOENT") return { version: 1, items: [] };
      throw new StoreError(`Could not read the store at ${this.file}: ${codeOf(error) ?? "unknown error"}.`, this.file);
    }
    try {
      const parsed = JSON.parse(text) as Partial<Record<keyof StoreFile, unknown>>;
      if (parsed.version === 1 && Array.isArray(parsed.items) && parsed.items.every(isItem)) {
        return parsed as StoreFile;
      }
    } catch {
      // Fall through to the one message for every kind of unreadable file.
    }
    throw new StoreError(`The store at ${this.file} is not one this version wrote. Move it aside to start again.`, this.file);
  }

  /** Write beside the file, flush, and rename over it, so a crash leaves the old file or the new one. */
  async #write(data: StoreFile): Promise<void> {
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Last look before the write lands: a process that was suspended long
      // enough to lose its lock read the file before somebody else changed it.
      if (this.#owner === null || (await this.#lockState())?.owner !== this.#owner) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw new LostLock("Another process took over the store while this one was stalled. Nothing was written. Try again.");
      }
      // On Windows a rename over a file another process has open for reading
      // fails with EPERM or EBUSY for as long as the read takes.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, this.file);
          break;
        } catch (error) {
          const busy = process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(codeOf(error) ?? "");
          if (!busy || attempt >= 50) throw error;
          await sleep(10 + Math.random() * 20);
        }
      }
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof StoreError) throw error;
      throw new StoreError(`Could not write the store at ${this.file}: ${codeOf(error) ?? "unknown error"}.`, this.file);
    }
  }

  /**
   * One writer at a time, across processes. The lock is a file created with
   * the exclusive flag, which is atomic on every platform Node runs on. It
   * holds a name only its maker knows.
   *
   * A lock left by a process that died is taken over, and that is the
   * delicate part. Two waiters can see the same stale lock; if each simply
   * removed "the lock file", the second would remove the fresh lock the
   * first had just made. So a takeover happens under a second exclusive
   * file, and inside it the lock is looked at again: it is removed only if
   * it is still stale and still carries the name that was seen.
   *
   * A holder that was suspended for longer than the stale time and lost its
   * lock finds that out twice: it will not write (see #write), and it will
   * not remove a lock that is no longer its own.
   */
  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const unusable = (error: unknown) =>
      new StoreError(`Could not write the store in ${this.dir}: ${codeOf(error) ?? "unknown error"}.`, this.dir);
    await mkdir(this.dir, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
      throw unusable(error);
    });
    const mine = `${process.pid}.${randomBytes(8).toString("hex")}`;
    const deadline = Date.now() + this.#waitMs;
    for (;;) {
      try {
        const handle = await open(this.#lock, "wx", 0o600);
        try {
          await handle.writeFile(mine);
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(this.#lock).catch(() => undefined);
          throw unusable(error);
        }
        await handle.close();
        break;
      } catch (error) {
        if (error instanceof StoreError) throw error;
        // Windows reports EPERM for a lock file another process is deleting.
        // Anywhere else EPERM means what it says, and waiting will not help.
        const contended = codeOf(error) === "EEXIST" || (codeOf(error) === "EPERM" && process.platform === "win32");
        if (!contended) throw unusable(error);
        const seen = await this.#lockState();
        if (seen && seen.age > this.#staleMs) await this.#takeOver(seen.owner);
        else if (Date.now() > deadline) throw new StoreError(`The store at ${this.file} is busy. Try again in a moment.`, this.file);
        else await sleep(5 + Math.random() * 25);
      }
    }
    this.#owner = mine;
    try {
      return await work();
    } finally {
      this.#owner = null;
      if ((await this.#lockState())?.owner === mine) await unlink(this.#lock).catch(() => undefined);
    }
  }

  async #lockState(): Promise<{ owner: string; age: number } | null> {
    try {
      const [info, owner] = await Promise.all([stat(this.#lock), readFile(this.#lock, "utf8")]);
      return { owner, age: Date.now() - info.mtimeMs };
    } catch {
      return null;
    }
  }

  /** Remove a stale lock, if it is still the one that was seen. One process at a time. */
  async #takeOver(owner: string): Promise<void> {
    const guard = `${this.#lock}.takeover`;
    try {
      await (await open(guard, "wx", 0o600)).close();
    } catch {
      // Somebody else is taking over. If they died doing it, clear the way for the next try.
      const age = await stat(guard).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > this.#staleMs) await unlink(guard).catch(() => undefined);
      await sleep(5 + Math.random() * 25);
      return;
    }
    try {
      const again = await this.#lockState();
      if (again?.owner === owner && again.age > this.#staleMs) await unlink(this.#lock).catch(() => undefined);
    } finally {
      await unlink(guard).catch(() => undefined);
    }
  }
}

// ---- the operations every face shares --------------------------------------

export interface NewItem {
  id: string;
  kind: Kind;
  target: string;
  label: string;
  expires: string | null;
  leadDays: number;
  consequence: string;
}

const sameDefinition = (a: Item, b: NewItem): boolean =>
  a.label === b.label && a.leadDays === b.leadDays && a.consequence === b.consequence && (a.kind !== "manual" || a.expires === b.expires);

/**
 * Adds an item. Adding exactly the same thing again changes nothing and says
 * so; adding the same id with different details is refused, so a repeat can
 * never quietly overwrite what was there.
 */
export async function addItem(store: ItemStore, next: NewItem, now: Date): Promise<{ item: Item; created: boolean }> {
  return store.transact<{ item: Item; created: boolean }>((items) => {
    const existing = items.find((i) => i.id === next.id);
    if (existing) {
      if (sameDefinition(existing, next)) return { items, result: { item: existing, created: false } };
      throw new StoreError(`${next.id} is already tracked with different details. Change it with update, or remove it first.`);
    }
    const item: Item = { ...next, createdAt: now.toISOString(), check: null, verifiedAt: null };
    return { items: [...items, item], result: { item, created: true } };
  });
}

export interface ItemChanges {
  label?: string | undefined;
  expires?: string | undefined;
  leadDays?: number | undefined;
  consequence?: string | undefined;
}

/** Changes fields of one item. A new date on a manual item is how something is marked renewed. */
export async function updateItem(store: ItemStore, id: string, changes: ItemChanges): Promise<Item> {
  return store.transact((items) => {
    const index = items.findIndex((i) => i.id === id);
    const found = items[index];
    if (!found) throw new StoreError(`There is no item ${id}. List the items to see the ids that exist.`);
    if (changes.expires !== undefined && found.kind !== "manual") {
      throw new StoreError(`The date of ${id} comes from its check, not from you. Run a check to refresh it.`);
    }
    const item: Item = {
      ...found,
      ...(changes.label !== undefined && { label: changes.label }),
      ...(changes.expires !== undefined && { expires: changes.expires }),
      ...(changes.leadDays !== undefined && { leadDays: changes.leadDays }),
      ...(changes.consequence !== undefined && { consequence: changes.consequence }),
    };
    return { items: items.with(index, item), result: item };
  });
}

/** Removes one item and returns it, or null if there was no such item. */
export async function removeItem(store: ItemStore, id: string): Promise<Item | null> {
  return store.transact((items) => {
    const found = items.find((i) => i.id === id) ?? null;
    return { items: found ? items.filter((i) => i.id !== id) : items, result: found };
  });
}

/** Records the outcome of a check. A failed check keeps the last known date. */
export async function recordCheck(
  store: ItemStore,
  id: string,
  outcome: { record: CheckRecord; expires?: string | null },
): Promise<Item | null> {
  return store.transact((items) => {
    const index = items.findIndex((i) => i.id === id);
    const found = items[index];
    // Removed while the check was running. Nothing to record.
    if (!found) return { items, result: null };
    const item: Item = {
      ...found,
      check: outcome.record,
      ...(outcome.record.ok && { expires: outcome.expires ?? null, verifiedAt: outcome.record.at }),
    };
    return { items: items.with(index, item), result: item };
  });
}
