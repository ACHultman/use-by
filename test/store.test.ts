import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { UserError } from "../src/model.js";
import { FileStore, MAX_ITEMS, MemoryStore, StoreError, addItem, defaultDataDir, recordCheck, removeItem, updateItem, type NewItem } from "../src/store.js";
import { scratch } from "./helpers.js";

const now = new Date("2026-12-24T12:00:00Z");
const draft = (name: string, over: Partial<NewItem> = {}): NewItem => ({
  id: `manual:${name}`,
  kind: "manual",
  target: name,
  label: name,
  expires: "2030-01-01T00:00:00.000Z",
  leadDays: 30,
  consequence: "",
  ...over,
});

describe("where the store goes", () => {
  const home = "/home/u";
  it("uses USE_BY_DATA_DIR when set, expanding a leading ~", () => {
    expect(defaultDataDir({ USE_BY_DATA_DIR: "/data/x" }, "linux", home)).toBe("/data/x");
    expect(defaultDataDir({ USE_BY_DATA_DIR: "~/x" }, "linux", home)).toBe(join(home, "x"));
    expect(defaultDataDir({ USE_BY_DATA_DIR: "~" }, "linux", home)).toBe(home);
  });
  it("refuses a relative path", () => {
    expect(() => defaultDataDir({ USE_BY_DATA_DIR: "data" }, "linux", home)).toThrow(/absolute path/);
  });
  it("follows XDG, ignoring a relative XDG_DATA_HOME as the spec says", () => {
    expect(defaultDataDir({ XDG_DATA_HOME: "/xdg" }, "linux", home)).toBe(join("/xdg", "use-by"));
    expect(defaultDataDir({ XDG_DATA_HOME: "relative" }, "linux", home)).toBe(join(home, ".local", "share", "use-by"));
  });
  it("uses %LOCALAPPDATA% on Windows", () => {
    expect(defaultDataDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32", "C:\\Users\\u")).toBe(join("C:\\Users\\u\\AppData\\Local", "use-by"));
  });
});

describe.each([
  ["the file store", (dir: string) => new FileStore(dir)],
  ["the in-memory store", () => new MemoryStore()],
])("%s", (_name, make) => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, remove: cleanup } = scratch());
  });
  afterEach(() => {
    cleanup();
  });

  it("adds, and does nothing when the same item is added again", async () => {
    const store = make(dir);
    expect((await addItem(store, draft("a"), now)).created).toBe(true);
    expect((await addItem(store, draft("a"), now)).created).toBe(false);
    expect((await store.list()).length).toBe(1);
  });

  it("refuses to overwrite an item by adding it again with different details", async () => {
    const store = make(dir);
    await addItem(store, draft("a"), now);
    await expect(addItem(store, draft("a", { leadDays: 5 }), now)).rejects.toThrow(/already tracked with different details/);
    await expect(addItem(store, draft("a", { expires: "2031-01-01T00:00:00.000Z" }), now)).rejects.toThrow(StoreError);
    expect((await store.list())[0]?.leadDays).toBe(30);
  });

  it("updates fields, and only lets a manual item's date be set by hand", async () => {
    const store = make(dir);
    await addItem(store, draft("a"), now);
    await addItem(store, draft("d", { id: "domain:example.com", kind: "domain", expires: null }), now);
    expect(await updateItem(store, "manual:a", { expires: "2032-01-01T00:00:00.000Z", leadDays: 90 })).toMatchObject({ expires: "2032-01-01T00:00:00.000Z", leadDays: 90, label: "a" });
    await expect(updateItem(store, "domain:example.com", { expires: "2032-01-01T00:00:00.000Z" })).rejects.toThrow(/comes from its check/);
    await expect(updateItem(store, "manual:nope", { leadDays: 1 })).rejects.toThrow(/no item manual:nope/);
  });

  it("removes an item, and says when there was none", async () => {
    const store = make(dir);
    await addItem(store, draft("a"), now);
    expect((await removeItem(store, "manual:a"))?.id).toBe("manual:a");
    expect(await removeItem(store, "manual:a")).toBeNull();
  });

  it("does not resurrect an item that was removed while its check was running", async () => {
    const store = make(dir);
    expect(await recordCheck(store, "tls:gone:443", { record: { at: now.toISOString(), ok: true, summary: "", problems: [], error: null } })).toBeNull();
    expect(await store.list()).toEqual([]);
  });
});

describe("the file on disk", () => {
  let dir: string;
  let cleanup: () => void;
  beforeEach(() => {
    ({ dir, remove: cleanup } = scratch());
  });
  afterEach(() => {
    cleanup();
  });

  it("creates nothing until the first write, and leaves no temp or lock files behind", async () => {
    const store = new FileStore(join(dir, "nested", "deeper"));
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(dir, "nested"))).toBe(false);
    await addItem(store, draft("a"), now);
    expect(readdirSync(join(dir, "nested", "deeper"))).toEqual(["items.json"]);
  });

  it("does not rewrite the file when nothing changed", async () => {
    const store = new FileStore(dir);
    await addItem(store, draft("a"), now);
    const before = readFileSync(store.file, "utf8");
    utimesSync(store.file, new Date(0), new Date(0));
    await addItem(store, draft("a"), now);
    await removeItem(store, "manual:missing");
    expect(readFileSync(store.file, "utf8")).toBe(before);
    expect(statSync(store.file).mtimeMs).toBe(0);
  });

  it("refuses a file it did not write instead of overwriting it", async () => {
    const store = new FileStore(dir);
    for (const junk of ["not json", '{"version":2,"items":[]}', '{"version":1,"items":[{"id":1}]}', '{"version":1,"items":[{"id":"x","kind":"bogus"}]}']) {
      writeFileSync(store.file, junk);
      await expect(store.list()).rejects.toThrow(/not one this version wrote/);
      await expect(addItem(store, draft("a"), now)).rejects.toThrow(UserError);
      expect(readFileSync(store.file, "utf8")).toBe(junk);
    }
  });

  it("holds a limit on how many items there can be", async () => {
    const store = new FileStore(dir);
    const items = Array.from({ length: MAX_ITEMS }, (_, i) => ({ ...draft(`n${i}`), createdAt: now.toISOString(), check: null, verifiedAt: null }));
    writeFileSync(store.file, JSON.stringify({ version: 1, items }));
    await expect(addItem(store, draft("one-more"), now)).rejects.toThrow(/more than 500 items/);
  });

  it("takes over a lock left by a process that died", async () => {
    const store = new FileStore(dir, { staleMs: 200, waitMs: 3000 });
    writeFileSync(`${store.file}.lock`, "99999");
    utimesSync(`${store.file}.lock`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect((await addItem(store, draft("a"), now)).created).toBe(true);
    expect(readdirSync(dir)).toEqual(["items.json"]);
  });

  // Found in review: two waiters saw the same stale lock, the first took it
  // over and made its own, and the second then renamed that live lock away.
  it("loses nothing when writers race to take over locks that keep being abandoned", async () => {
    const stores = Array.from({ length: 8 }, () => new FileStore(dir, { staleMs: 500, waitMs: 30_000 }));
    const lock = join(dir, "items.json.lock");
    const state = { planting: true };
    const planter = (async () => {
      while (state.planting) {
        try {
          writeFileSync(lock, "dead", { flag: "wx" });
          utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
        } catch {
          // held, or being taken over
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    await Promise.all(stores.map(async (store, s) => {
      for (let i = 0; i < 25; i++) await addItem(store, draft(`s${s}-n${i}`), now);
    }));
    state.planting = false;
    await planter;
    expect((await new FileStore(dir).list()).length).toBe(200);
  }, 60_000);

  it("does not write, or remove the lock, once another process has taken the lock over", async () => {
    const store = new FileStore(dir);
    await addItem(store, draft("before"), now);
    // What a holder suspended for longer than the stale time wakes up to.
    const store2 = new FileStore(dir, { staleMs: 60_000, waitMs: 300 });
    let tries = 0;
    const stalled = store2.transact(() => {
      tries++;
      writeFileSync(`${store.file}.lock`, "somebody-else");
      return { items: [], result: null };
    });
    // It starts again from the top, finds the lock held by the other, and says so.
    await expect(stalled).rejects.toThrow(/is busy\. Try again in a moment\./);
    expect(tries).toBe(1);
    expect(readFileSync(`${store.file}.lock`, "utf8")).toBe("somebody-else");
    expect(readdirSync(dir).sort()).toEqual(["items.json", "items.json.lock"]);
    unlinkSync(`${store.file}.lock`);
    expect((await store.list()).map((i) => i.id)).toEqual(["manual:before"]);
  });

  it("does a change again from the start when its lock was lost and has since come free", async () => {
    const store = new FileStore(dir);
    await addItem(store, draft("before"), now);
    let tries = 0;
    await store.transact((items) => {
      // First time round, somebody takes the lock over, changes the file and leaves.
      if (++tries === 1) {
        writeFileSync(store.file, JSON.stringify({ version: 1, items: [...items, { ...items[0], id: "manual:theirs" }] }));
        unlinkSync(`${store.file}.lock`);
      }
      return { items: [...items, ...items.slice(0, 1).map((first) => ({ ...first, id: "manual:mine" }))], result: null };
    });
    expect(tries).toBe(2);
    expect((await store.list()).map((i) => i.id)).toEqual(["manual:before", "manual:theirs", "manual:mine"]);
    expect(readdirSync(dir)).toEqual(["items.json"]);
  });

  it("waits for a lock that is held, and gives up in words if it stays held", async () => {
    const store = new FileStore(dir, { staleMs: 60_000, waitMs: 300 });
    writeFileSync(`${store.file}.lock`, "99999");
    await expect(addItem(store, draft("a"), now)).rejects.toThrow(/is busy\. Try again in a moment\./);
  });

  it("loses nothing when many writers in one process go at once", async () => {
    const store = new FileStore(dir);
    await Promise.all(Array.from({ length: 40 }, (_, i) => addItem(store, draft(`n${i}`), now)));
    expect((await store.list()).length).toBe(40);
  });

  // too-loud 0.1.0 lost writes here. Eight processes, each adding 12 items and
  // touching one shared item 12 times, with no coordination but the lock.
  it("loses nothing when several processes write at the same moment", async () => {
    const writer = fileURLToPath(new URL("./fixtures/writer.mjs", import.meta.url));
    const store = new FileStore(dir);
    await addItem(store, draft("shared", { id: "eol:shared@1", kind: "eol", expires: null }), now);
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const exits = await Promise.all(
      names.map(async (name) => {
        const child = spawn(process.execPath, [writer, dir, name, "12"], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        const [code] = (await once(child, "exit")) as [number | null];
        return { code, stderr };
      }),
    );
    expect(exits).toEqual(names.map(() => ({ code: 0, stderr: "" })));
    const items = await store.list();
    expect(items.length).toBe(1 + names.length * 12);
    for (const name of names) {
      for (let i = 0; i < 12; i++) expect(items.find((item) => item.id === `manual:${name}-${i}`)?.leadDays).toBe(i);
    }
    expect(items.find((item) => item.id === "eol:shared@1")?.check?.summary).toMatch(/^[a-h] 11$/);
    expect(readdirSync(dir)).toEqual(["items.json"]);
    expect(() => JSON.parse(readFileSync(store.file, "utf8")) as unknown).not.toThrow();
  }, 60_000);
});
