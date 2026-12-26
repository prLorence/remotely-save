import { strict as assert } from "assert";
import Module from "module";

/** main.ts extends classes of Obsidian, which only exist inside the app. */
const loadPlugin = () => {
  const loader = Module as any;
  const load = loader._load;
  function Stub() {}
  const obsidian = new Proxy(
    { Platform: {} },
    { get: (t: any, p) => t[p] ?? Stub }
  );
  loader._load = (request: string, ...rest: unknown[]) => {
    if (request === "obsidian" || request.endsWith(".worker")) {
      return obsidian; // the worker needs the self of a web worker
    }
    return load(request, ...rest);
  };
  try {
    return require("../src/main").default;
  } finally {
    loader._load = load;
  }
};

describe("Sync on save", () => {
  const makePlugin = () => {
    const plugin = new (loadPlugin())();
    const kv = new Map<string, unknown>();
    const note = { path: "note.md", stat: { mtime: 0 } };
    const runs: string[] = [];
    plugin.manifest = { name: "Remotely Save" };
    plugin.i18n = { t: (x: string) => x };
    plugin.vaultRandomID = "v1";
    plugin.db = {
      simpleKVForMiscTbl: {
        getItem: async (k: string) => kv.get(k) ?? null,
        setItem: async (k: string, v: unknown) => void kv.set(k, v),
      },
    };
    plugin.app = { workspace: { getActiveFile: () => note } };
    plugin.syncRun = async (source: string) => void runs.push(source);
    /** Reports a sync that took this long and ends now. */
    const finishSync = (durationMs: number) =>
      plugin.reportSyncResult(
        "auto_sync_on_save",
        {
          status: "ok",
          durationMs,
          countsByAction: {},
          conflicts: [],
          failures: [],
          runtimeSkips: [],
        },
        () => {}
      );
    return { plugin, note, runs, finishSync };
  };

  it("syncs a note that was saved while the last sync ran", async () => {
    const { plugin, note, runs, finishSync } = makePlugin();
    // saved a second before the end of a sync of 5 seconds: too late for that sync, and the
    // delayed check of the save comes after its end
    note.stat.mtime = Date.now() - 1000;
    await finishSync(5000);
    await plugin._checkCurrFileModified("FILE_CHANGES");
    assert.deepEqual(runs, ["auto_sync_on_save"]);
  });

  it("does not sync again for a note that the last sync saw", async () => {
    const { plugin, note, runs, finishSync } = makePlugin();
    note.stat.mtime = Date.now() - 10_000;
    await finishSync(5000);
    await plugin._checkCurrFileModified("FILE_CHANGES");
    assert.deepEqual(runs, []);
  });
});
