import { strict as assert } from "assert";
import Module from "module";
import type { LocalFile, LocalStore, SyncResult } from "../src/sync/types";
import { MAX_LOCAL_CHANGED_FOLLOW_UPS, SyncOnSave } from "../src/syncOnSave";

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

const makeClock = () => {
  let now = 1_700_000_000_000;
  let nextId = 1;
  const timers: FakeTimer[] = [];
  const setTimeout = (fn: () => void, ms = 0) => {
    const t: FakeTimer = { id: nextId++, at: now + ms, fn, cleared: false };
    timers.push(t);
    return t.id;
  };
  const clearTimeout = (id?: number) => {
    const t = timers.find((x) => x.id === id);
    if (t) {
      t.cleared = true;
    }
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    while (true) {
      const next = timers
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) {
        break;
      }
      next.cleared = true;
      now = next.at;
      next.fn();
      await Promise.resolve();
    }
    now = target;
  };
  return {
    get now() {
      return now;
    },
    setTimeout,
    clearTimeout,
    advance,
  };
};

const makeResult = (overrides: Partial<SyncResult> = {}): SyncResult => ({
  status: "ok",
  mode: "bidirectional",
  firstSync: false,
  firstSyncCompleted: false,
  countsByAction: {},
  countsBySkipReason: {},
  failures: [],
  runtimeSkips: [],
  conflicts: [],
  warnings: [],
  startedAtMs: 1_700_000_000_000,
  durationMs: 100,
  ...overrides,
});

describe("SyncOnSave (unit)", () => {
  const makeUnit = (delayMs = 500) => {
    const clock = makeClock();
    let delay = delayMs;
    let syncing = false;
    let runs = 0;
    const exists = new Set<string>();
    const sos = new SyncOnSave({
      getDelayMs: () => delay,
      isSyncing: () => syncing,
      isSkippedPath: (p) => p.startsWith(".trash/"),
      pathExists: (p) => exists.has(p),
      triggerSync: () => {
        runs++;
      },
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: (id) => clock.clearTimeout(id),
      now: () => clock.now,
    });
    return {
      clock,
      sos,
      exists,
      get runs() {
        return runs;
      },
      setDelay: (ms: number) => {
        delay = ms;
      },
      setSyncing: (v: boolean) => {
        syncing = v;
      },
    };
  };

  it("returns the original LocalStore unchanged when sync on save is off", () => {
    const { sos } = makeUnit(-1);
    const original: LocalStore = {
      appends: true,
      list: async () => ({ files: [], folders: [] }),
      stat: async () => null,
      read: async () => new ArrayBuffer(0),
      write: async () => ({ key: "a.md", size: 1, mtimeMs: 1 }),
      trash: async () => {},
      trashBytes: async () => {},
      removeFolderIfEmpty: async () => false,
    };
    assert.equal(sos.wrapLocalStore(original), original);
  });

  it("preserves this, private fields, members, return values, and errors on wrapped LocalStore", async () => {
    const { sos } = makeUnit(500);
    class CustomStore implements LocalStore {
      #tag = "secret";
      extra = 42;
      get appends() {
        return this.#tag === "secret";
      }
      async list() {
        return { files: [], folders: [this.#tag] };
      }
      async stat() {
        return null;
      }
      async read() {
        return new ArrayBuffer(0);
      }
      async write(key: string): Promise<LocalFile> {
        if (this.#tag !== "secret") {
          throw new Error("lost this");
        }
        return { key, size: 7, mtimeMs: 123 };
      }
      async trash(key: string): Promise<any> {
        if (this.#tag !== "secret") {
          throw new Error("lost this");
        }
        if (key === "sync-throw") {
          throw new Error("sync boom");
        }
        return "sentinel";
      }
      async trashBytes() {}
      async removeFolderIfEmpty() {
        return false;
      }
    }
    const store = new CustomStore();
    const wrapped = sos.wrapLocalStore(store);
    assert.equal("removeStaleTempFiles" in wrapped, false);
    assert.equal((wrapped as CustomStore).extra, 42);
    assert.equal(wrapped.appends, true);
    assert.deepEqual(await wrapped.list(), { files: [], folders: ["secret"] });
    const detachedList = wrapped.list;
    assert.deepEqual(await detachedList(), { files: [], folders: ["secret"] });
    assert.deepEqual(
      await wrapped.write("a.md", new ArrayBuffer(0), { mtimeMs: 1 }),
      {
        key: "a.md",
        size: 7,
        mtimeMs: 123,
      }
    );
    assert.equal(await wrapped.trash("a.md"), "sentinel");
    await assert.rejects(() => wrapped.trash("sync-throw"), /sync boom/);

    // Synchronous throw stays synchronous.
    const syncThrowStore: LocalStore = {
      ...store,
      appends: true,
      list: async () => ({ files: [], folders: [] }),
      stat: async () => null,
      read: async () => new ArrayBuffer(0),
      write: () => {
        throw new Error("immediate");
      },
      trash: () => {
        throw new Error("immediate trash");
      },
      trashBytes: async () => {},
      removeFolderIfEmpty: async () => false,
    };
    const w2 = sos.wrapLocalStore(syncThrowStore);
    assert.throws(
      () => w2.write("a.md", new ArrayBuffer(0), { mtimeMs: 1 }),
      /immediate/
    );
    assert.throws(() => w2.trash("a.md"), /immediate trash/);
  });

  it("never lets bookkeeping errors alter what write or trash returns or throws", async () => {
    const clock = makeClock();
    let nowCalls = 0;
    const sos = new SyncOnSave({
      getDelayMs: () => 500,
      isSyncing: () => false,
      isSkippedPath: () => false,
      pathExists: () => true,
      triggerSync: () => {},
      setTimer: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimer: (id) => clock.clearTimeout(id),
      now: () => {
        nowCalls++;
        throw new Error("clock broke");
      },
    });
    const store: LocalStore = {
      appends: true,
      list: async () => ({ files: [], folders: [] }),
      stat: async () => null,
      read: async () => new ArrayBuffer(0),
      write: async (key) => ({ key, size: 3, mtimeMs: 99 }),
      trash: async () => "ok" as any,
      trashBytes: async () => {},
      removeFolderIfEmpty: async () => false,
    };
    const wrapped = sos.wrapLocalStore(store);
    assert.deepEqual(
      await wrapped.write("a.md", new ArrayBuffer(0), { mtimeMs: 1 }),
      { key: "a.md", size: 3, mtimeMs: 99 }
    );
    assert.equal(await wrapped.trash("a.md"), "ok");
    assert.ok(nowCalls >= 2);
  });

  it("waits the configured delay and stops repeating local_changed_during_sync follow-ups", async () => {
    const u = makeUnit(500);
    const skipResult = makeResult({
      status: "partial",
      runtimeSkips: [
        {
          key: "a.md",
          action: "download_create",
          reason: "local_changed_during_sync",
        },
      ],
    });
    for (let i = 0; i < MAX_LOCAL_CHANGED_FOLLOW_UPS + 3; i++) {
      u.sos.onSyncResult(skipResult, false);
      u.sos.onSyncDone();
      await u.clock.advance(499);
      assert.equal(u.runs, Math.min(i, MAX_LOCAL_CHANGED_FOLLOW_UPS));
      await u.clock.advance(1);
    }
    assert.equal(u.runs, MAX_LOCAL_CHANGED_FOLLOW_UPS);

    // A new user change resets the cap.
    u.sos.onFileChange("a.md", "modify", { size: 5, mtime: u.clock.now + 10 });
    await u.clock.advance(500);
    assert.equal(u.runs, MAX_LOCAL_CHANGED_FOLLOW_UPS + 1);
    u.sos.onSyncResult(skipResult, false);
    u.sos.onSyncDone();
    await u.clock.advance(500);
    assert.equal(u.runs, MAX_LOCAL_CHANGED_FOLLOW_UPS + 2);
  });
});

describe("Sync on save (all vault changes)", () => {
  type Listener = (...args: any[]) => unknown;
  class FakeEvents {
    private map = new Map<string, Set<Listener>>();
    on(name: string, fn: Listener) {
      let set = this.map.get(name);
      if (!set) {
        set = new Set();
        this.map.set(name, set);
      }
      set.add(fn);
      return { name, fn };
    }
    off(name: string, fn: Listener) {
      this.map.get(name)?.delete(fn);
    }
    offref(ref: { name: string; fn: Listener }) {
      this.off(ref.name, ref.fn);
    }
    trigger(name: string, ...args: any[]) {
      for (const fn of [...(this.map.get(name) ?? [])]) {
        fn(...args);
      }
    }
  }
  class FakeFolder {
    children: unknown[] = [];
    constructor(public path: string) {}
  }

  const { World } = require("./sync/fakes") as typeof import("./sync/fakes");
  const { bootstrap } =
    require("./sync/harness") as typeof import("./sync/harness");

  let activeDevice: any;
  let clock: ReturnType<typeof makeClock>;

  const loadFullPlugin = () => {
    const cached = { ...require.cache };
    const stub = (request: string, exports: unknown) => {
      const id = require.resolve(request);
      require.cache[id] = {
        id,
        filename: id,
        loaded: true,
        exports,
      } as unknown as NodeJS.Module;
    };
    class Component {
      private refs: Array<{ off?: () => void }> = [];
      constructor(
        public app?: unknown,
        public manifest?: unknown
      ) {}
      registerEvent(ref: any) {
        this.refs.push(ref);
      }
      registerInterval(id: number) {
        return id;
      }
      addCommand() {}
      addRibbonIcon() {
        return undefined;
      }
      addSettingTab() {}
      registerObsidianProtocolHandler() {}
      async loadData() {
        return (this as any).data ?? {};
      }
      async saveData() {}
    }
    const obsidian = new Proxy(
      {
        Plugin: Component,
        Events: FakeEvents,
        TFolder: FakeFolder,
        Platform: {},
        Notice: class {
          containerEl = { addEventListener() {} };
          setMessage() {}
          hide() {}
        },
        requireApiVersion: () => true,
        moment: { locale: () => "en" },
        addIcon: () => {},
        setIcon: () => {},
      } as Record<string, unknown>,
      { get: (t, p: string) => (p in t ? t[p] : class {}) }
    );
    const resolve = (Module as any)._resolveFilename;
    (Module as any)._resolveFilename = function (
      request: string,
      ...rest: unknown[]
    ) {
      return request === "obsidian"
        ? "obsidian"
        : resolve.call(this, request, ...rest);
    };
    try {
      for (const id of Object.keys(require.cache)) {
        if (id.includes("/src/")) {
          delete require.cache[id];
        }
      }
      require.cache.obsidian = {
        id: "obsidian",
        filename: "obsidian",
        loaded: true,
        exports: obsidian,
      } as unknown as NodeJS.Module;
      stub("lucide", {
        createElement: () => ({ setAttribute() {}, empty() {} }),
      });
      stub("../src/localdb", {
        ...require("../src/localdb"),
        prepareDBs: async () => {
          const kv = new Map<string, unknown>();
          return {
            db: {
              syncPlansTbl: {
                getItem: async (k: string) => kv.get(k) ?? null,
                setItem: async (k: string, v: unknown) => void kv.set(k, v),
                keys: async () => [...kv.keys()],
              },
              simpleKVForMiscTbl: {
                getItem: async (k: string) => kv.get(k) ?? null,
                setItem: async (k: string, v: unknown) => void kv.set(k, v),
              },
            },
            vaultRandomID: "v1",
          };
        },
        upsertPluginVersionByVault: async () => {},
        clearAllLoggerOutputRecords: async () => {},
      });
      stub("../src/sync/adapters/obsidianLocal", {
        // biome-ignore lint/complexity/useArrowFunction: called with new
        ObsidianLocalStore: function () {
          return activeDevice.local;
        },
      });
      stub("../src/sync/adapters/s3RemoteFactory", {
        createS3RemoteStore: () => activeDevice.remote,
      });
      return require("../src/main").default;
    } finally {
      (Module as any)._resolveFilename = resolve;
      for (const id of Object.keys(require.cache)) {
        if (!(id in cached)) {
          delete require.cache[id];
        }
      }
      Object.assign(require.cache, cached);
    }
  };

  let PluginClass: any;
  const globals: { window?: unknown } = globalThis;
  const previousWindow = globals.window;
  const origConsole = {
    info: console.info,
    debug: console.debug,
    error: console.error,
    warn: console.warn,
  };

  before(() => {
    clock = makeClock();
    globals.window = {
      setTimeout: (fn: () => void, ms?: number) => clock.setTimeout(fn, ms),
      clearTimeout: (id?: number) => clock.clearTimeout(id),
      setInterval: () => 0,
      clearInterval: () => {},
      moment: () => ({ format: () => "" }),
    };
    console.info = console.debug = console.error = console.warn = () => {};
    PluginClass = loadFullPlugin();
  });

  after(() => {
    globals.window = previousWindow;
    Object.assign(console, origConsole);
  });

  const makeWorldPlugin = async (
    settings: Record<string, unknown> = {},
    opts: { deferLayoutReady?: boolean; device?: any; world?: any } = {}
  ) => {
    clock = makeClock();
    const world = opts.world ?? new World();
    const device = opts.device ?? world.device("A");
    activeDevice = device;

    const vaultEvents = new FakeEvents();
    const layoutCallbacks: Array<() => void> = [];
    const existing = new Map<string, any>();
    const vault = Object.assign(vaultEvents, {
      configDir: ".obsidian",
      adapter: {
        exists: async () => false,
        getResourcePath: () => "/vault",
        stat: async (p: string) => existing.get(p) ?? null,
      },
      getAbstractFileByPath: (p: string) => existing.get(p) ?? null,
    });
    const workspace = {
      on: () => ({}),
      getActiveFile: () => ({
        path: "active.md",
        stat: { size: 10, mtime: 100 },
      }),
      onLayoutReady: (cb: () => void) => {
        if (opts.deferLayoutReady) {
          layoutCallbacks.push(cb);
        } else {
          cb();
        }
      },
    };
    const plugin = new PluginClass(
      { vault, workspace },
      { id: "remotely-save", name: "Remotely Save", version: "0.7.6" }
    );
    plugin.data = {
      syncOnSaveAfterMilliseconds: 1000,
      enableStatusBarInfo: false,
      ...settings,
    };
    plugin.tryToAddIgnoreFile = async () => {};
    await plugin.onload();
    plugin.syncHistory = device.history;
    plugin.syncVaultId = device.vaultId;
    plugin.getResolvedSettings = () => ({ ...plugin.settings, password: "" });

    const sources: string[] = [];
    const pendingRuns: Promise<void>[] = [];
    const origSyncRun = plugin.syncRun.bind(plugin);
    plugin.syncRun = (source: string, runOpts?: any) => {
      sources.push(source);
      const p = origSyncRun(source, runOpts);
      pendingRuns.push(p);
      return p;
    };

    const fileOf = (path: string, size = 10, mtime = clock.now) => ({
      path,
      stat: { size, mtime, ctime: mtime },
    });

    const emitModify = (path: string, size = 10, mtime = clock.now) => {
      const f = fileOf(path, size, mtime);
      existing.set(path, f);
      vaultEvents.trigger("modify", f);
    };
    const emitCreate = (path: string, size = 10, mtime = clock.now) => {
      const f = fileOf(path, size, mtime);
      existing.set(path, f);
      vaultEvents.trigger("create", f);
    };
    const emitDelete = (path: string, size = 10, mtime = clock.now) => {
      const f = fileOf(path, size, mtime);
      existing.delete(path);
      vaultEvents.trigger("delete", f);
    };
    const emitRename = (
      newPath: string,
      oldPath: string,
      size = 10,
      mtime = clock.now
    ) => {
      const f = fileOf(newPath, size, mtime);
      existing.delete(oldPath);
      existing.set(newPath, f);
      vaultEvents.trigger("rename", f, oldPath);
    };

    return {
      plugin,
      world,
      device,
      vault,
      vaultEvents,
      existing,
      sources,
      pendingRuns,
      layoutCallbacks,
      fileOf,
      emitModify,
      emitCreate,
      emitDelete,
      emitRename,
      setActiveDevice: () => {
        activeDevice = device;
      },
      waitForRuns: async () => {
        while (pendingRuns.length > 0) {
          await pendingRuns.shift();
        }
      },
      flushLayoutReady: () => {
        while (layoutCallbacks.length > 0) {
          layoutCallbacks.shift()!();
        }
      },
      origSyncRun,
    };
  };

  const settle = async (ms = 0) => {
    if (ms > 0) {
      await clock.advance(ms);
    }
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };

  it("syncs a note that was saved while the last sync ran", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    const origList = ctx.device.remote.list.bind(ctx.device.remote);
    let savedDuringSync = 0;
    ctx.device.remote.list = async (...args: any[]) => {
      await new Promise((r) => setTimeout(r, 20));
      savedDuringSync = Date.now();
      await new Promise((r) => setTimeout(r, 20));
      return origList(...args);
    };
    await ctx.plugin.syncRun("manual");
    // Delayed modify event for a save made while that sync was running.
    ctx.emitModify("note.md", 10, savedDuringSync);
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);
  });

  it("does not sync again for a note that the last sync saw", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    const savedBeforeSync = Date.now() - 10_000;
    await ctx.plugin.syncRun("manual");
    // Delayed modify event arriving after the sync ended for an older save.
    ctx.emitModify("note.md", 10, savedBeforeSync);
    await settle(1000);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual"]);
  });

  it("triggers one sync after the configured delay for a non-active file modify", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 1500 });
    ctx.emitModify("other.md", 20, 5000);
    await settle(1499);
    assert.deepEqual(ctx.sources, []);
    await settle(1);
    assert.deepEqual(ctx.sources, ["auto_sync_on_save"]);
  });

  it("triggers sync for create, delete, and rename (including crossing skip boundary)", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.emitCreate("new.md");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["auto_sync_on_save"]);

    ctx.emitDelete("new.md");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["auto_sync_on_save", "auto_sync_on_save"]);

    ctx.emitRename("restored.md", ".trash/old.md");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, [
      "auto_sync_on_save",
      "auto_sync_on_save",
      "auto_sync_on_save",
    ]);

    ctx.emitRename(".trash/gone.md", "gone.md");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, [
      "auto_sync_on_save",
      "auto_sync_on_save",
      "auto_sync_on_save",
      "auto_sync_on_save",
    ]);
  });

  it("groups rapid changes to multiple files into one sync after the delay", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 1000 });
    ctx.emitModify("a.md");
    await settle(400);
    ctx.emitCreate("b.md");
    await settle(400);
    ctx.emitDelete("c.md");
    await settle(999);
    assert.deepEqual(ctx.sources, []);
    await settle(1);
    assert.deepEqual(ctx.sources, ["auto_sync_on_save"]);
  });

  it("ignores files excluded by skip rules and folder events", async () => {
    const ctx = await makeWorldPlugin({
      syncOnSaveAfterMilliseconds: 500,
      syncConfigDir: true,
      ignorePaths: ["^private/"],
      skipSizeLargerThan: 100,
    });
    ctx.emitModify(".obsidian/plugins/remotely-save/data.json", 10);
    ctx.emitModify(".obsidian/plugins/remotely-save/main.js", 10);
    ctx.emitModify(".obsidian/plugins/remotely-save/device-id", 10);
    ctx.emitModify(".obsidian/workspace.json", 10);
    ctx.emitModify(".obsidian/workspace-mobile.json", 10);
    ctx.emitCreate(".trash/deleted.md", 10);
    ctx.emitCreate(".note.md.rs-tmp-abc123", 10);
    ctx.emitModify("private/secret.md", 10);
    ctx.emitModify("huge.bin", 200);
    ctx.emitRename(".obsidian/workspace.json", ".obsidian/workspace");
    ctx.vaultEvents.trigger("create", new FakeFolder("empty-dir"));
    ctx.vaultEvents.trigger("delete", new FakeFolder("empty-dir"));
    await settle(5000);
    assert.deepEqual(ctx.sources, []);
  });

  it("triggers one more sync (not several) when multiple changes happen during a running sync", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const origList = ctx.device.remote.list.bind(ctx.device.remote);
    let first = true;
    ctx.device.remote.list = async (...args: any[]) => {
      if (first) {
        first = false;
        await gate;
      }
      return origList(...args);
    };

    const run = ctx.plugin.syncRun("manual");
    await settle();
    assert.equal(ctx.plugin.isSyncing, true);

    ctx.emitModify("a.md");
    ctx.emitCreate("b.md");
    ctx.emitDelete("c.md");
    await settle(2000);
    assert.deepEqual(ctx.sources, ["manual"]);

    release();
    await run;
    await settle(2000);
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);
  });

  it("does not trigger another sync for downloads, overwrites, merges, or deletions written by sync itself", async () => {
    const ctx = await makeWorldPlugin({
      syncOnSaveAfterMilliseconds: 500,
      syncConfigDir: true,
    });
    ctx.device.local.put("over.md", "v1");
    ctx.device.local.put("del.md", "v1");
    ctx.device.local.put(".obsidian/app.json", JSON.stringify({ a: 1 }));
    await bootstrap(ctx.device);

    ctx.world.clock.advance(5000);
    ctx.device.bucket.externalWrite("dl.md", "from remote");
    ctx.device.bucket.externalWrite("over.md", "from remote v2");
    ctx.device.bucket.externalDelete("del.md");
    ctx.device.bucket.externalWrite(
      ".obsidian/app.json",
      JSON.stringify({ a: 1, b: 2 })
    );
    ctx.world.clock.advance(1000);
    ctx.device.local.put(".obsidian/app.json", JSON.stringify({ a: 1, c: 3 }));

    // Emit vault events synchronously when the local store mutates files, as Obsidian does.
    const writtenStats = new Map<string, { size: number; mtimeMs: number }>();
    const origWrite = ctx.device.local.write.bind(ctx.device.local);
    ctx.device.local.write = async (key: string, content: any, opts: any) => {
      if (opts.expect) {
        ctx.emitDelete(key, opts.expect.size, opts.expect.mtimeMs);
      }
      const after = await origWrite(key, content, opts);
      writtenStats.set(key, { size: after.size, mtimeMs: after.mtimeMs });
      // simulate temp rename + modify inside write before returning
      ctx.emitRename(key, `.${key}.rs-tmp-abc`, after.size, after.mtimeMs);
      return after;
    };
    const origTrash = ctx.device.local.trash.bind(ctx.device.local);
    ctx.device.local.trash = async (key: string) => {
      await origTrash(key);
      ctx.emitDelete(key);
    };

    await ctx.plugin.syncRun("manual");
    // Also simulate delayed Obsidian watcher events after sync finishes.
    for (const [k, s] of writtenStats) {
      ctx.emitModify(k, s.size, s.mtimeMs);
    }
    ctx.emitDelete("del.md");
    // Delayed delete from the overwrite of over.md (file still exists).
    ctx.vaultEvents.trigger("delete", ctx.fileOf("over.md"));
    await settle(5000);
    assert.deepEqual(ctx.sources, ["manual"]);
  });

  it("does not loop when a platform fails to preserve mtime on download", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.bucket.seed("note.md", "remote content");
    const origWrite = ctx.device.local.write.bind(ctx.device.local);
    let actual: { size: number; mtimeMs: number } | undefined;
    ctx.device.local.write = async (key: string, content: any, opts: any) => {
      const after = await origWrite(key, content, {
        ...opts,
        mtimeMs: opts.mtimeMs + 9999,
      });
      actual = { size: after.size, mtimeMs: after.mtimeMs };
      return after;
    };
    await ctx.plugin.syncRun("manual");
    assert.ok(actual);
    ctx.emitCreate("note.md", actual.size, actual.mtimeMs);
    await settle(5000);
    assert.deepEqual(ctx.sources, ["manual"]);
  });

  it("still triggers a sync when the user edits or deletes a file after sync wrote it", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.local.put("over.md", "v1");
    await bootstrap(ctx.device);
    ctx.world.clock.advance(5000);
    ctx.device.bucket.externalWrite("over.md", "v2");
    await ctx.plugin.syncRun("manual");
    const stat = ctx.device.local.files.get("over.md");

    // User edits the file afterwards (different mtime/size).
    ctx.emitModify("over.md", stat.size + 5, stat.mtimeMs + 1000);
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);

    // User deletes the file afterwards (file no longer exists).
    ctx.emitDelete("over.md");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, [
      "manual",
      "auto_sync_on_save",
      "auto_sync_on_save",
    ]);
  });

  it("stops pending sync-on-save when turning the setting off", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 1000 });
    ctx.emitModify("note.md");
    await settle(200);

    ctx.plugin.settings.syncOnSaveAfterMilliseconds = -1;
    ctx.plugin.toggleSyncOnSaveIfSet();
    await settle(5000);
    assert.deepEqual(ctx.sources, []);
  });

  it("cancels pending sync-on-save and init sync timers on unload", async () => {
    const ctx = await makeWorldPlugin({
      syncOnSaveAfterMilliseconds: 1000,
      initRunAfterMilliseconds: 2000,
    });
    ctx.emitModify("note.md");
    await settle(200);
    await ctx.plugin.onunload();
    await settle(5000);
    assert.deepEqual(ctx.sources, []);
  });

  it("does not schedule init sync if unloaded before layout ready", async () => {
    const ctx = await makeWorldPlugin(
      { initRunAfterMilliseconds: 2000, syncOnSaveAfterMilliseconds: -1 },
      { deferLayoutReady: true }
    );
    await ctx.plugin.onunload();
    ctx.flushLayoutReady();
    await settle(5000);
    assert.deepEqual(ctx.sources, []);
  });

  it("does not treat unsent local changes as synced after pull-now", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    const saveMtime = Date.now() - 1000;
    ctx.device.local.put("note.md", "unsent local edit");

    await ctx.plugin.syncRun("manual", { mode: "pull" });
    assert.equal(ctx.device.bucket.content("note.md"), undefined);

    ctx.emitModify("note.md", 17, saveMtime);
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);
    assert.equal(ctx.device.bucket.content("note.md"), "unsent local edit");
  });

  it("keeps prior bidirectional mark across pull-now so unsent edits still upload", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.local.put("base.md", "v1");
    await ctx.plugin.syncRun("manual");

    const saveMtime = Date.now() + 50;
    ctx.device.local.put("note.md", "unsent local edit");

    await new Promise((r) => setTimeout(r, 100));
    await ctx.plugin.syncRun("manual", { mode: "pull" });
    assert.equal(ctx.device.bucket.content("note.md"), undefined);

    ctx.emitModify("note.md", 17, saveMtime);
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "manual", "auto_sync_on_save"]);
    assert.equal(ctx.device.bucket.content("note.md"), "unsent local edit");
  });

  it("does not loop between two devices syncing notes and merging settings", async () => {
    const world = new World();
    const devA = world.device("A");
    const devB = world.device("B");
    const ctxA = await makeWorldPlugin(
      { syncOnSaveAfterMilliseconds: 500, syncConfigDir: true },
      { world, device: devA }
    );
    const ctxB = await makeWorldPlugin(
      { syncOnSaveAfterMilliseconds: 500, syncConfigDir: true },
      { world, device: devB }
    );

    const hookDeviceEvents = (ctx: typeof ctxA) => {
      const origWrite = ctx.device.local.write.bind(ctx.device.local);
      ctx.device.local.write = async (key: string, content: any, opts: any) => {
        if (opts.expect) {
          ctx.emitDelete(key, opts.expect.size, opts.expect.mtimeMs);
        }
        const after = await origWrite(key, content, opts);
        ctx.emitRename(key, `.${key}.rs-tmp-xyz`, after.size, after.mtimeMs);
        ctx.emitModify(key, after.size, after.mtimeMs);
        return after;
      };
      const origTrash = ctx.device.local.trash.bind(ctx.device.local);
      ctx.device.local.trash = async (key: string) => {
        await origTrash(key);
        ctx.emitDelete(key);
      };
    };
    hookDeviceEvents(ctxA);
    hookDeviceEvents(ctxB);

    // Bootstrap both devices with a shared note and settings file.
    devA.local.put("shared.md", "v1");
    devA.local.put(".obsidian/app.json", JSON.stringify({ a: 1 }));
    ctxA.setActiveDevice();
    await ctxA.plugin.syncRun("manual");
    ctxB.setActiveDevice();
    await ctxB.plugin.syncRun("manual");
    await settle(5000);
    assert.deepEqual(ctxB.sources, ["manual"]);

    // Conflicting edits to app.json and a note update on A.
    world.clock.advance(5000);
    devA.local.put(".obsidian/app.json", JSON.stringify({ a: 1, b: 2 }));
    devA.local.put("shared.md", "v2 from A");
    world.clock.advance(1000);
    devB.local.put(".obsidian/app.json", JSON.stringify({ a: 1, c: 3 }));

    ctxA.setActiveDevice();
    await ctxA.plugin.syncRun("manual");
    ctxB.setActiveDevice();
    await ctxB.plugin.syncRun("manual");
    await settle(5000);
    await ctxA.waitForRuns();
    await ctxB.waitForRuns();
    assert.deepEqual(ctxA.sources, ["manual", "manual"]);
    assert.deepEqual(ctxB.sources, ["manual", "manual"]);

    // One more sync on A brings down the merged settings without looping.
    ctxA.setActiveDevice();
    await ctxA.plugin.syncRun("manual");
    await settle(5000);
    assert.deepEqual(ctxA.sources, ["manual", "manual", "manual"]);
    assert.deepEqual(JSON.parse(devA.local.content(".obsidian/app.json")!), {
      a: 1,
      b: 2,
      c: 3,
    });
    assert.deepEqual(JSON.parse(devB.local.content(".obsidian/app.json")!), {
      a: 1,
      b: 2,
      c: 3,
    });
    assert.equal(devB.local.content("shared.md"), "v2 from A");
  });

  it("triggers a delayed follow-up sync when a file changes between write and stat (local_changed_during_sync)", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.bucket.seed("race.md", "remote");
    const origWrite = ctx.device.local.write.bind(ctx.device.local);
    let raced = false;
    ctx.device.local.write = async (key: string, content: any, opts: any) => {
      const after = await origWrite(key, content, opts);
      if (!raced && key === "race.md") {
        raced = true;
        // Simulate a user save landing between rename and stat.
        ctx.device.local.put(key, "remote plus user save");
        return { ...after, size: after.size + 15, mtimeMs: after.mtimeMs + 1 };
      }
      return after;
    };

    await ctx.plugin.syncRun("manual");
    await settle(499);
    assert.deepEqual(ctx.sources, ["manual"]);
    await settle(1);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);
  });

  it("stops repeating local_changed_during_sync follow-ups without a new user change", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.bucket.seed("race.md", "remote");
    const origWrite = ctx.device.local.write.bind(ctx.device.local);
    let calls = 0;
    ctx.device.local.write = async (key: string, content: any, opts: any) => {
      const after = await origWrite(key, content, opts);
      if (key === "race.md" && calls < 10) {
        calls++;
        ctx.device.local.put(key, `changed-${calls}`);
        return {
          ...after,
          size: after.size + calls,
          mtimeMs: after.mtimeMs + calls,
        };
      }
      return after;
    };

    await ctx.plugin.syncRun("manual");
    for (let i = 0; i < 8; i++) {
      await settle(500);
      await ctx.waitForRuns();
    }
    assert.equal(ctx.sources.length, 1 + MAX_LOCAL_CHANGED_FOLLOW_UPS);
  });

  it("does not suppress a user edit that arrives while sync fails its precondition on the same path", async () => {
    const ctx = await makeWorldPlugin({ syncOnSaveAfterMilliseconds: 500 });
    ctx.device.local.put("race.md", "v1");
    await bootstrap(ctx.device);
    ctx.world.clock.advance(5000);
    ctx.device.bucket.externalWrite("race.md", "from remote");

    const origWrite = ctx.device.local.write.bind(ctx.device.local);
    ctx.device.local.write = async (key: string, content: any, opts: any) => {
      // User edits while write is in flight, causing precondition failure.
      ctx.device.local.put(key, "user edit during write");
      ctx.emitModify(key, 22, 999999);
      return origWrite(key, content, opts);
    };

    await ctx.plugin.syncRun("manual");
    await settle(500);
    await ctx.waitForRuns();
    assert.deepEqual(ctx.sources, ["manual", "auto_sync_on_save"]);
  });
});
