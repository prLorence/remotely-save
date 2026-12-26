/**
 * The command "pull now": the plugin's real commands, syncRun and dialogs, over the real engine
 * with the in-memory device and bucket of tests/sync. Obsidian is replaced by stubs.
 */

import { strict as assert } from "assert";
import type { Vault } from "obsidian";
import { exportVaultSyncPlansToFiles } from "../src/debugMode";
import type RemotelySavePlugin from "../src/main";
import { type Device, World } from "./sync/fakes";
import {
  anyMutations,
  assertOk,
  bootstrap,
  callsOf,
  sync,
} from "./sync/harness";

type Command = { id: string; name: string; callback: () => unknown };
type Button = { text: string; click: () => void };
type Result = {
  status: string;
  mode: string;
  abortReason?: string;
  firstSync: boolean;
};
/** What the tests use of the loaded plugin. */
type LoadedPlugin = RemotelySavePlugin & {
  commands: Command[];
  saved: number;
  data: unknown;
};

let device: Device;
let dialogs: Modal[] = [];
let buttons: Button[] = [];

/** Any element of a dialog: every method returns another one. */
const element = (): object =>
  new Proxy(
    {},
    { get: (_, p) => (p === "then" ? undefined : () => element()) }
  );

class Component {
  contentEl = element();
  containerEl = element();
  constructor(
    public app?: unknown,
    public manifest?: unknown
  ) {}
}

class Plugin extends Component {
  commands: Command[] = [];
  saved = 0;
  data: unknown = {};
  addCommand(c: Command) {
    this.commands.push(c);
  }
  async loadData() {
    return this.data;
  }
  async saveData() {
    this.saved++;
  }
  addRibbonIcon() {
    return undefined;
  }
  addSettingTab() {}
  registerObsidianProtocolHandler() {}
  registerInterval(x: number) {
    return x;
  }
  registerEvent() {}
}

class Modal extends Component {
  onOpen() {}
  open() {
    dialogs.push(this);
  }
  close() {}
}

class Setting {
  addButton(build: (b: object) => void) {
    const button = { text: "", click: () => {} };
    const api = {
      setButtonText: (t: string) => {
        button.text = t;
      },
      setWarning: () => {},
      onClick: (f: () => void) => {
        button.click = f;
      },
    };
    build(api);
    buttons.push(button);
    return this;
  }
}

const obsidian = new Proxy(
  {
    Plugin,
    Modal,
    Setting,
    Events: class {
      trigger() {}
    },
    // no status bar here, so a manual run keeps a notice up while it runs
    Notice: class extends Component {
      setMessage() {}
      hide() {}
    },
    Platform: {},
    requireApiVersion: () => true,
    moment: { locale: () => "en" },
    addIcon: () => {},
    setIcon: () => {},
  } as Record<string, unknown>,
  // whatever else a module extends or reads when it is loaded
  { get: (t, p: string) => (p in t ? t[p] : class {}) }
);

const table = () => {
  const m = new Map<string, unknown>();
  let n = 0;
  return {
    getItem: async (k: string) => m.get(k) ?? null,
    // plan records are keyed by the millisecond: two quick runs must both stay
    setItem: async (k: string, v: unknown) => m.set(`${k}\t${n++}`, v),
    keys: async () => [...m.keys()],
  };
};

/** Loads src/main.ts with the stubs, and leaves the module cache as it was for other tests. */
const loadPlugin = () => {
  const cached = { ...require.cache };
  const stub = (request: string, exports: unknown) => {
    const id = require.resolve(request);
    // only these fields of a module are read on require
    require.cache[id] = {
      id,
      filename: id,
      loaded: true,
      exports,
    } as unknown as NodeJS.Module;
  };
  const Module = require("module");
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (request: string, ...rest: unknown[]) {
    return request === "obsidian"
      ? "obsidian"
      : resolve.call(this, request, ...rest);
  };
  try {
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
      prepareDBs: async () => ({
        db: { syncPlansTbl: table(), simpleKVForMiscTbl: table() },
        vaultRandomID: "v",
      }),
      upsertPluginVersionByVault: async () => {},
      clearAllLoggerOutputRecords: async () => {},
    });
    stub("../src/sync/adapters/obsidianLocal", {
      // biome-ignore lint/complexity/useArrowFunction: called with new
      ObsidianLocalStore: function () {
        return device.local;
      },
    });
    stub("../src/sync/adapters/s3RemoteFactory", {
      createS3RemoteStore: () => device.remote,
    });
    return require("../src/main").default;
  } finally {
    Module._resolveFilename = resolve;
    for (const id of Object.keys(require.cache)) {
      if (!(id in cached)) {
        delete require.cache[id];
      }
    }
    Object.assign(require.cache, cached);
  }
};

describe('command "pull now"', () => {
  let PluginClass: new (app: unknown, manifest: unknown) => LoadedPlugin;
  let plugin: LoadedPlugin;
  let world: World;
  let runs: Promise<void>[];
  const globals: { window?: unknown } = globalThis;
  const previousWindow = globals.window;
  const { info, debug, error } = console;

  before(() => {
    globals.window = {
      setInterval,
      clearInterval,
      // for the timestamp of a stored sync plan
      moment: () => ({ format: () => "" }),
    };
    console.info = console.debug = console.error = () => {};
    PluginClass = loadPlugin();
  });

  after(() => {
    globals.window = previousWindow;
    Object.assign(console, { info, debug, error });
  });

  /** Settings with their secrets; the stubbed remote reads none of them. */
  const resolved = () => ({ ...plugin.settings, password: "" });

  /** A loaded plugin with the given saved mode, on a fresh device. */
  const start = async (saved: "bidirectional" | "push" = "bidirectional") => {
    world = new World();
    device = world.device("A");
    dialogs = [];
    buttons = [];
    runs = [];
    const adapter = {
      exists: async () => false,
      getResourcePath: () => "/vault",
    };
    plugin = new PluginClass(
      {
        vault: { adapter, configDir: ".obsidian" },
        workspace: { onLayoutReady() {} },
      },
      { id: "remotely-save", name: "Remotely Save", version: "0" }
    );
    plugin.data = { syncDirection: saved, enableStatusBarInfo: false };
    plugin.tryToAddIgnoreFile = async () => {};
    await plugin.onload();
    plugin.saved = 0;
    Object.assign(plugin, {
      syncHistory: device.history,
      syncVaultId: device.vaultId,
      getResolvedSettings: resolved,
    });
    const syncRun = plugin.syncRun.bind(plugin);
    plugin.syncRun = (...args) => {
      const run = syncRun(...args);
      runs.push(run);
      return run;
    };
  };

  const settle = async () => {
    while (runs.length > 0) {
      await runs.shift();
    }
    world.clock.advance(5000);
  };

  const invoke = (id: "pull-now" | "start-sync") => {
    plugin.commands.find((c) => c.id === id)!.callback();
  };

  const run = async (id: "pull-now" | "start-sync") => {
    invoke(id);
    await settle();
  };

  const approve = async () => {
    assert.equal(dialogs.length, 1, "one dialog");
    dialogs.pop()!.onOpen();
    buttons.find((b) => b.text === "Run anyway")!.click();
    buttons = [];
    await settle();
  };

  /** The stored sync runs, the newest last. */
  const records = async (): Promise<{ result: Result }[]> => {
    const { syncPlansTbl } = plugin.db;
    return Promise.all(
      (await syncPlansTbl.keys()).map(async (k) => {
        const record = await syncPlansTbl.getItem<{ syncPlan: string }>(k);
        return JSON.parse(record!.syncPlan);
      })
    );
  };
  const lastResult = async () => (await records()).slice(-1)[0].result;

  const remoteState = () =>
    Object.fromEntries(
      [...device.bucket.objects.keys()].map((k) => [
        k,
        device.bucket.content(k),
      ])
    );

  const assertSavedMode = (mode: string) => {
    assert.equal(plugin.settings.syncDirection, mode);
    assert.equal(plugin.saved, 0, "settings are not saved");
  };

  it("is listed next to start sync", async () => {
    await start();
    const ids = plugin.commands.map((c) => c.id);
    assert.equal(ids[ids.indexOf("start-sync") + 1], "pull-now");
    assert.equal(plugin.commands[ids.indexOf("pull-now")].name, "pull now");
  });

  for (const saved of ["bidirectional", "push"] as const) {
    it(`saved ${saved}: no remote write or delete and no local delete; the next sync uses ${saved} again`, async () => {
      await start(saved);
      for (const k of ["edited.md", "gone-here.md", "gone-there.md"]) {
        device.local.put(k, "v1");
      }
      await bootstrap(device);
      world.clock.advance(5000);
      device.local.put("edited.md", "local edit");
      device.local.put("new.md", "local new");
      device.local.remove("gone-here.md");
      device.bucket.externalDelete("gone-there.md");
      const remoteBefore = remoteState();
      const mark = world.recorder.mark();

      await run("pull-now");

      const result = await lastResult();
      assert.equal(result.status, "ok");
      assert.equal(result.mode, "pull");
      assert.deepEqual(remoteState(), remoteBefore);
      const mutations = world.recorder
        .since(mark)
        .filter((c) => c.port === "remote" && /^(write|delete)/.test(c.op));
      assert.deepEqual(mutations, []);
      assert.equal(device.local.content("edited.md"), "local edit");
      assert.equal(device.local.content("new.md"), "local new");
      assert.equal(device.local.content("gone-there.md"), "v1");
      assertSavedMode(saved);

      await run("start-sync");
      assert.equal((await lastResult()).mode, saved);
      assert.equal(device.bucket.content("edited.md"), "local edit");
      assert.equal(device.bucket.content("new.md"), "local new");
    });
  }

  it("local-only new and locally edited files stay and are not uploaded; bidirectional uploads them", async () => {
    await start();
    device.local.put("edited.md", "v1");
    await bootstrap(device);
    world.clock.advance(5000);
    device.local.put("edited.md", "local edit");
    device.local.put("new.md", "local new");

    await run("pull-now");
    assert.deepEqual(remoteState(), { "edited.md": "v1" });
    assert.equal(device.local.content("edited.md"), "local edit");
    assert.equal(device.local.content("new.md"), "local new");

    await run("start-sync");
    assert.deepEqual(remoteState(), {
      "edited.md": "local edit",
      "new.md": "local new",
    });
  });

  it("deleted locally: the bucket keeps the file and the next bidirectional sync downloads it again (A6)", async () => {
    await start();
    device.local.put("a.md", "v1");
    device.local.put("keep.md", "k");
    await bootstrap(device);
    device.local.remove("a.md");

    await run("pull-now");
    assert.equal(device.bucket.content("a.md"), "v1");
    assert.equal(device.local.content("a.md"), undefined);

    await run("start-sync");
    assert.equal(device.bucket.content("a.md"), "v1");
    assert.equal(device.local.content("a.md"), "v1");
  });

  it("deleted in the bucket: the local file stays after the pull, the later sync removes it", async () => {
    await start();
    device.local.put("a.md", "v1");
    device.local.put("keep.md", "k");
    await bootstrap(device);
    device.bucket.externalDelete("a.md");

    await run("pull-now");
    assert.equal(device.local.content("a.md"), "v1");

    await run("start-sync");
    assert.equal(device.local.content("a.md"), undefined);
    assert.equal(device.bucket.content("a.md"), undefined);
    assert.deepEqual(device.local.trashedContents("a.md"), ["v1"]);
  });

  it("changed on both sides: the bucket version wins, the local one goes to the trash", async () => {
    await start();
    device.local.put("a.md", "v1");
    await bootstrap(device);
    world.clock.advance(5000);
    device.bucket.externalWrite("a.md", "bucket edit");
    world.clock.advance(1000);
    device.local.put("a.md", "newer local edit");

    await run("pull-now");
    assert.equal(device.local.content("a.md"), "bucket edit");
    assert.equal(device.bucket.content("a.md"), "bucket edit");
    assert.deepEqual(device.local.trashedContents("a.md"), [
      "newer local edit",
    ]);
  });

  it("as the first sync of a device: a bidirectional sync then deletes nothing and uploads local-only files", async () => {
    await start();
    device.bucket.seed("remote.md", "r");
    device.bucket.seed("both.md", "bucket");
    device.local.put("both.md", "local");
    device.local.put("local.md", "l");

    await run("pull-now");
    assert.equal((await lastResult()).firstSync, true);
    assert.deepEqual(remoteState(), { "remote.md": "r", "both.md": "bucket" });
    assert.equal(device.local.content("remote.md"), "r");
    assert.equal(device.local.content("both.md"), "bucket");
    assert.deepEqual(device.local.trashedContents("both.md"), ["local"]);

    const mark = world.recorder.mark();
    await run("start-sync");
    assert.deepEqual(remoteState(), {
      "remote.md": "r",
      "both.md": "bucket",
      "local.md": "l",
    });
    assert.deepEqual([...device.local.files.keys()].sort(), [
      "both.md",
      "local.md",
      "remote.md",
    ]);
    assert.deepEqual(
      world.recorder.since(mark).filter((c) => /delete|trash/.test(c.op)),
      []
    );
  });

  /** 25 files in sync, then 20 of them changed or deleted in the bucket, and a local-only file. */
  const manyChanges = async (change: "write" | "delete") => {
    await start();
    for (let i = 0; i < 25; i++) {
      device.local.put(`f${i}.md`, "v1");
    }
    await bootstrap(device);
    world.clock.advance(5000);
    for (let i = 0; i < 20; i++) {
      if (change === "write") {
        device.bucket.externalWrite(`f${i}.md`, "v2");
      } else {
        device.bucket.externalDelete(`f${i}.md`);
      }
    }
    device.local.put("new.md", "n");
  };

  it("mass-change guard: the run that the user approves is a pull too", async () => {
    await manyChanges("write");

    await run("pull-now");
    assert.equal((await lastResult()).abortReason, "guard_tripped");
    assert.equal(device.local.content("f0.md"), "v1");

    await approve();
    const result = await lastResult();
    assert.equal(result.status, "ok");
    assert.equal(result.mode, "pull");
    assert.equal(device.local.content("f0.md"), "v2");
    assert.equal(device.bucket.content("new.md"), undefined);
    assertSavedMode("bidirectional");
  });

  it("missing files: the run that the user approves is a pull too", async () => {
    await manyChanges("delete");

    await run("pull-now");
    assert.equal(
      (await lastResult()).abortReason,
      "remote_mostly_missing_with_history"
    );

    await approve();
    const result = await lastResult();
    assert.equal(result.status, "ok");
    assert.equal(result.mode, "pull");
    assert.equal(device.local.content("f0.md"), "v1");
    assert.equal(device.bucket.content("f0.md"), undefined);
    assert.equal(device.bucket.content("new.md"), undefined);
    assertSavedMode("bidirectional");
  });

  it("a run approved from a start sync dialog still uses the saved mode", async () => {
    await manyChanges("write");
    await run("start-sync");
    await approve();
    assert.equal((await lastResult()).mode, "bidirectional");
    assert.equal(device.bucket.content("new.md"), "n");
  });

  it("failed run: the saved mode is unchanged", async () => {
    await start("push");
    device.bucket.seed("a.md", "r");
    plugin.getResolvedSettings = () => {
      throw new Error("no secrets");
    };
    await run("pull-now");
    assertSavedMode("push");

    plugin.getResolvedSettings = resolved;
    device.remote.list = async () => {
      throw new Error("offline");
    };
    await run("pull-now");
    assert.equal((await lastResult()).abortReason, "listing_failed");
    assertSavedMode("push");
  });

  it("stopped run: the saved mode is unchanged", async () => {
    await start("push");
    device.bucket.seed("a.md", "r");
    invoke("pull-now");
    // private; the status dialog calls it
    (plugin as unknown as { running: { stop(): void } }).running.stop();
    await settle();
    assert.equal((await lastResult()).abortReason, "cancelled");
    assertSavedMode("push");
  });

  it("while a sync runs: shows its progress and starts no second run", async () => {
    await start();
    device.local.put("new.md", "n");
    invoke("start-sync");
    invoke("pull-now");
    assert.equal(dialogs.length, 1, "the progress dialog");
    await settle();
    assert.deepEqual(
      (await records()).map((r) => r.result.mode),
      ["bidirectional"]
    );
    assert.equal(callsOf(await sync(device), "remote", "write").length, 0);
  });

  it("the exported sync plan shows that the run was a pull", async () => {
    await start();
    device.bucket.seed("a.md", "r");
    await run("pull-now");

    let text = "";
    const vault = {
      adapter: {
        exists: async () => true,
        write: async (_: string, t: string) => {
          text = t;
        },
        append: async (_: string, t: string) => {
          text += t;
        },
      },
    };
    await exportVaultSyncPlansToFiles(
      plugin.db,
      // only the adapter is used
      vault as unknown as Vault,
      plugin.vaultRandomID,
      1,
      false,
      "debug/"
    );
    const exported = JSON.parse(text.split("```json\n")[1].split("\n```")[0]);
    assert.equal(exported.result.mode, "pull");
    assert.equal(exported.plan.mode, "pull");
    const bidi = await sync(device);
    assertOk(bidi);
    assert.deepEqual(
      anyMutations(bidi).filter((c) => c.port === "remote"),
      []
    );
  });
});
