import { strict as assert } from "assert";
import { runSync } from "../../src/sync/engine";
import {
  canonicalIdentity,
  identityHashInput,
  markerKey,
} from "../../src/sync/identity";
import { applySkipRules } from "../../src/sync/skip";
import type {
  BaseRecord,
  LocalListing,
  RemoteListing,
  SkipRuleInput,
  SyncMode,
} from "../../src/sync/types";
import {
  LossTracker,
  NodeHasher,
  Recorder,
  RemoteBucket,
  FakeClock as SyncClock,
  MemHistory as SyncMemHistory,
  MemLocal as SyncMemLocal,
  MemRemote as SyncMemRemote,
} from "../sync/fakes";
import {
  ctx,
  defaultSettings,
  FakeClock,
  MemRemote,
  makeDevice,
} from "./fakes";

const emptyRemote = (): RemoteListing => ({
  files: [],
  folderMarkers: [],
  skippedRaw: [],
  duplicates: [],
});

const input = (over: Partial<SkipRuleInput> = {}): SkipRuleInput => ({
  settings: { syncConfigDir: true, ignorePaths: [], skipSizeLargerThan: -1 },
  configDir: ".obsidian",
  pluginId: "remotely-save",
  local: { files: [], folders: [] },
  remote: emptyRemote(),
  base: [],
  ...over,
});

const rf = (key: string, size = 5) => ({
  key,
  token: '"t"',
  storedSize: size,
  plainSize: size,
  lastModifiedMs: 1000,
});
const lf = (key: string, size = 5) => ({ key, size, mtimeMs: 1000 });
const br = (key: string): BaseRecord => ({
  key,
  identityHash: "h",
  local: { size: 5, mtimeMs: 1000 },
  remote: { token: '"t"', storedSize: 5 },
  syncedAtMs: 1,
  via: "adopt",
});

/** Reason for a key seen on one side, or "sync". */
const reasonAs = (
  key: string,
  side: "local" | "remote" | "base",
  over: Partial<SkipRuleInput> = {}
) => {
  const local: LocalListing = {
    files: side === "local" ? [lf(key)] : [],
    folders: [],
  };
  const remote = emptyRemote();
  if (side === "remote") {
    remote.files.push(rf(key));
  }
  const out = applySkipRules(
    input({ local, remote, base: side === "base" ? [br(key)] : [], ...over })
  );
  const s = out.skipped.find((x) => x.key === key);
  return s === undefined ? "sync" : s.reason;
};

const GOLDEN: [string, string][] = [
  ["Notes/a.md", "sync"],
  ["_templates/daily.md", "sync"],
  ["_attachments/img.png", "sync"],
  [
    "_debug_remotely_save/sync_plans_hist_exported_on_1.md",
    "plugin_debug_folder",
  ],
  [".trash/old.md", "hidden"],
  ["Notes/.draft.md", "hidden"],
  [".obsidian-mobile/app.json", "hidden"],
  [".git/config", "junk"],
  [".DS_Store", "junk"],
  ["Notes/.DS_Store", "junk"],
  ["Docs/._photo.jpg", "junk"],
  ["Docs/~$report.docx", "junk"],
  ["__MACOSX/a.txt", "junk"],
  [".obsidian/app.json", "sync"],
  [".obsidian/appearance.json", "sync"],
  [".obsidian/core-plugins.json", "sync"],
  [".obsidian/workspace.json", "workspace_state"],
  [".obsidian/workspace-mobile.json", "workspace_state"],
  [".obsidian/workspace", "workspace_state"],
  [".obsidian/plugins/dataview/data.json", "sync"],
  [".obsidian/plugins/dataview/main.js", "sync"],
  [".obsidian/plugins/x/.hotreload", "sync"],
  [".obsidian/plugins/x/node_modules/a.js", "junk"],
  [".obsidian/plugins/remotely-save/data.json", "plugin_data"],
  // A12: the whole own plugin folder is skipped.
  [".obsidian/plugins/remotely-save/main.js", "plugin_private"],
  [".obsidian/plugins/remotely-save/manifest.json", "plugin_private"],
  [".obsidian/plugins/remotely-save/styles.css", "plugin_private"],
  [".obsidian/plugins/remotely-save/device-id", "plugin_private"],
  [".obsidian/plugins/remotely-save/955.main.js", "plugin_private"],
  // A1: atomic-write temp files.
  ["Notes/.a.md.rs-tmp-abc123", "junk"],
  [".obsidian/themes/Minimal/theme.css", "sync"],
  ["/abs.md", "invalid_key"],
  ["a/../b.md", "invalid_key"],
  ["a//b.md", "invalid_key"],
  ["a\\b.md", "invalid_key"],
  ["a/./b.md", "invalid_key"],
  ["a\u0001.md", "invalid_key"],
  ["dir/", "invalid_key"],
];

describe("Engine impl: skip rules", () => {
  for (const [key, expected] of GOLDEN) {
    it(`${JSON.stringify(key)} gives ${expected} on every side`, () => {
      for (const side of ["local", "remote", "base"] as const) {
        assert.equal(reasonAs(key, side), expected, `side ${side}`);
      }
    });
  }

  it("syncHiddenFolders syncs a listed top-level hidden folder and nothing else hidden", () => {
    const over = {
      settings: {
        syncConfigDir: true,
        ignorePaths: [],
        skipSizeLargerThan: -1,
        syncHiddenFolders: [".smart-env"],
      },
    };
    for (const side of ["local", "remote", "base"] as const) {
      assert.equal(reasonAs(".smart-env/multi/a.ajson", side, over), "sync");
      assert.equal(reasonAs(".smart-env/.cache/x.json", side, over), "sync");
      assert.equal(reasonAs(".trash/old.md", side, over), "hidden");
      assert.equal(reasonAs("Notes/.smart-env/a.ajson", side, over), "hidden");
      assert.equal(reasonAs(".smart-env/.DS_Store", side, over), "junk");
      assert.equal(reasonAs(".smart-env/.a.ajson.rs-tmp-abc123", side, over), "junk");
    }
  });

  it("syncConfigDir=false skips the config dir, data.json stays plugin_data", () => {
    const over = {
      settings: {
        syncConfigDir: false,
        ignorePaths: [],
        skipSizeLargerThan: -1,
      },
    };
    assert.equal(
      reasonAs(".obsidian/app.json", "remote", over),
      "config_dir_disabled"
    );
    assert.equal(
      reasonAs(".obsidian/plugins/remotely-save/data.json", "remote", over),
      "plugin_data"
    );
  });

  it("folder markers, case and type conflicts", () => {
    const remote = emptyRemote();
    remote.files.push(rf("Notes/A.md"), rf("Notes/x"), rf("caf\u00e9.md"));
    remote.folderMarkers.push("Folder/");
    const out = applySkipRules(
      input({
        local: {
          files: [
            lf("Notes/a.md"),
            lf("Notes/x/y.md"),
            lf("cafe\u0301.md".normalize("NFD")),
          ],
          folders: ["Notes/", "Notes/x/"],
        },
        remote,
      })
    );
    const r = Object.fromEntries(out.skipped.map((s) => [s.key, s.reason]));
    assert.equal(r["Folder/"], "folder_marker");
    assert.equal(r["Notes/A.md"], "case_conflict");
    assert.equal(r["Notes/a.md"], "case_conflict");
    assert.equal(r["Notes/x"], "type_conflict");
    assert.equal(r["Notes/x/y.md"], "type_conflict");
    assert.equal(r["caf\u00e9.md"], "case_conflict");
    assert.deepEqual(out.local, []);
    assert.deepEqual(out.remote, []);
  });

  it("ignorePaths matches the key or an ancestor; a bad regex is a config error", () => {
    const over = {
      settings: {
        syncConfigDir: true,
        ignorePaths: ["^Archive/$", ""],
        skipSizeLargerThan: -1,
      },
    };
    assert.equal(reasonAs("Archive/old.md", "local", over), "ignore_paths");
    assert.equal(reasonAs("Archive2/old.md", "local", over), "sync");
    const bad = applySkipRules(
      input({
        settings: {
          syncConfigDir: true,
          ignorePaths: ["("],
          skipSizeLargerThan: -1,
        },
      })
    );
    assert.ok(bad.configError);
  });

  it("too_large uses the local size, the remote plain size, else the stored size", () => {
    const over = {
      settings: { syncConfigDir: true, ignorePaths: [], skipSizeLargerThan: 5 },
    };
    assert.equal(reasonAs("a.md", "local", over), "sync"); // exactly at the limit
    const remote = emptyRemote();
    remote.files.push({
      key: "b.md",
      token: '"t"',
      storedSize: 50,
      lastModifiedMs: 1,
    });
    const out = applySkipRules(input({ ...over, remote }));
    assert.equal(out.skipped[0].reason, "too_large");
  });

  it("rules 1 to 11 prune the base record, rules 12 to 15 keep it", () => {
    const out = applySkipRules(
      input({
        local: { files: [{ key: "z.md", size: 1, mtimeMs: 0 }], folders: [] },
        base: [br(".trash/x.md"), br("z.md")],
      })
    );
    const r = Object.fromEntries(out.skipped.map((s) => [s.key, s]));
    assert.equal(r[".trash/x.md"].pruneBase, true);
    assert.equal(r["z.md"].reason, "local_stat_invalid");
    assert.equal(r["z.md"].pruneBase, false);
  });
});

describe("Engine impl: identity", () => {
  const id = (over: Record<string, string> = {}) =>
    canonicalIdentity({
      endpoint: "s3.example.com",
      bucket: "b",
      prefix: "vault",
      password: "",
      encryptionMethod: "rclone-base64",
      ...over,
    });
  it("canonicalises endpoint and prefix", () => {
    assert.deepEqual(id(), id({ endpoint: "https://S3.example.com/" }));
    assert.deepEqual(id({ prefix: "/vault/" }), id({ prefix: "vault/" }));
    assert.equal(id().prefix, "vault/");
    assert.notDeepEqual(id({ prefix: "" }), id());
    assert.notDeepEqual(id({ password: "x" }), id());
    assert.equal(id({ password: "x" }).encryption, "rclone-base64");
    assert.equal(
      identityHashInput(id()),
      "remotely-save-engine/identity/v1\nhttps://s3.example.com\nb\nvault/\nnone"
    );
    // A3: the marker check is part of the hash input.
    assert.equal(
      identityHashInput({ ...id(), check: "c" }),
      "remotely-save-engine/identity/v1\nhttps://s3.example.com\nb\nvault/\nnone\nc"
    );
  });
  it("A3: the marker sits next to the prefix", () => {
    assert.equal(markerKey("vault/"), "vault.remotely-save.json");
    assert.equal(markerKey("a/b/"), "a/b.remotely-save.json");
    assert.equal(markerKey(""), ".remotely-save.json");
  });
  it("throws for a password with an unknown method", () => {
    assert.throws(() => id({ password: "x", encryptionMethod: "unknown" }));
  });
});

describe("Engine impl: a record of a file gone from both sides", () => {
  const sync = (
    d: ReturnType<typeof makeDevice>,
    mode: SyncMode = "bidirectional"
  ) =>
    runSync(d.ports, defaultSettings({ syncDirection: mode }), ctx(), {
      dryRun: false,
    });

  const makeSyncDevice = (opts: {
    bucket: RemoteBucket;
    clock: SyncClock;
    vaultId: string;
    caseInsensitive?: boolean;
    normalize?: "none" | "NFC" | "NFD";
  }) => {
    const local = new SyncMemLocal({
      name: opts.vaultId,
      clock: opts.clock,
      caseInsensitive: opts.caseInsensitive,
      normalize: opts.normalize,
    });
    const remote = new SyncMemRemote(
      opts.bucket,
      new Recorder(),
      new LossTracker(),
      { name: opts.vaultId }
    );
    const history = new SyncMemHistory({ name: opts.vaultId });
    return {
      local,
      remote,
      history,
      ports: {
        local,
        remote,
        history,
        clock: opts.clock,
        hasher: new NodeHasher(),
      },
      run: (mode: SyncMode = "bidirectional") =>
        runSync(
          {
            local,
            remote,
            history,
            clock: opts.clock,
            hasher: new NodeHasher(),
          },
          defaultSettings({ syncDirection: mode }),
          ctx({ vaultId: opts.vaultId }),
          { dryRun: false }
        ),
    };
  };

  it("does not block a file whose name differs in case, on a device that lags behind", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    A.local.put("Note.md", "text");
    A.local.put("other.md", "other");
    await sync(A);
    await sync(B);
    // the documented way to change the case: a different name, sync, rename again
    for (const [from, to] of [
      ["Note.md", "tmp.md"],
      ["tmp.md", "note.md"],
    ]) {
      clock.advance(5000);
      A.local.files.set(to, A.local.files.get(from)!);
      A.local.files.delete(from);
      await sync(A);
    }
    // B was not there in between; its user moves the old spelling out of the way
    B.local.files.delete("Note.md");

    const r = await sync(B);
    assert.equal(r.countsBySkipReason.case_conflict, undefined);
    assert.equal(B.local.text("note.md"), "text");
    assert.deepEqual(
      (await B.history.loadBase("v1")).map((x) => x.key).sort(),
      ["note.md", "other.md"]
    );
  });

  it("still blocks when the lagging device still has the old spelling on a case-insensitive FS", async () => {
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const A = makeSyncDevice({ bucket, clock, vaultId: "A" });
    const B = makeSyncDevice({
      bucket,
      clock,
      vaultId: "B",
      caseInsensitive: true,
    });
    A.local.put("Note.md", "old");
    A.local.put("other.md", "other");
    await A.run();
    await B.run();
    A.local.rename("Note.md", "tmp.md", clock.advance(5000));
    await A.run();
    A.local.rename("tmp.md", "note.md", clock.advance(5000));
    await A.run();

    // B still has Note.md locally: collision MUST stay active
    const r = await B.run();
    assert.equal(r.countsBySkipReason.case_conflict, 2);
    assert.equal(B.local.content("Note.md"), "old");
    assert.deepEqual(B.local.liveKeys(), ["Note.md", "other.md"]);
  });

  it("unblocks NFC/NFD after the old spelling is gone from both sides, and keeps blocking while live", async () => {
    const nfc = "caf\u00e9.md";
    const nfd = "cafe\u0301.md";
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const A = makeSyncDevice({ bucket, clock, vaultId: "A" });
    const B = makeSyncDevice({ bucket, clock, vaultId: "B" });
    A.local.put(nfc, "espresso");
    A.local.put("other.md", "other");
    await A.run();
    await B.run();
    A.local.rename(nfc, "tmp.md", clock.advance(5000));
    await A.run();
    A.local.rename("tmp.md", nfd, clock.advance(5000));
    await A.run();

    // While B still has NFC, collision protects both.
    const blocked = await B.run();
    assert.equal(blocked.countsBySkipReason.case_conflict, 2);
    assert.equal(B.local.content(nfc), "espresso");

    // Once B removes NFC, NFD syncs cleanly and old NFC base is pruned.
    B.local.remove(nfc);
    const ok = await B.run();
    assert.equal(ok.countsBySkipReason.case_conflict, undefined);
    assert.equal(B.local.content(nfd), "espresso");
    assert.deepEqual((await B.history.loadBase("B")).map((x) => x.key).sort(), [
      nfd,
      "other.md",
    ]);
  });

  it("does not block a folder that took the name of a deleted file, nor a file that took a deleted folder's name", async () => {
    const clock = new FakeClock();
    const remote = new MemRemote(clock);
    const A = makeDevice(clock, remote);
    const B = makeDevice(clock, remote);
    A.local.put("x", "file");
    A.local.put("other.md", "other");
    await sync(A);
    await sync(B);
    A.local.files.delete("x");
    await sync(A);
    clock.advance(5000);
    A.local.put("x/y.md", "inside");
    await sync(A);
    B.local.files.delete("x");

    const r = await sync(B);
    assert.equal(r.countsBySkipReason.type_conflict, undefined);
    assert.equal(B.local.text("x/y.md"), "inside");

    // Reverse: base-only x/y.md must not block file x, unless local empty folder x/ still exists.
    const withEmptyFolder = applySkipRules(
      input({
        remote: { ...emptyRemote(), files: [rf("x")] },
        local: { files: [], folders: ["x/"] },
        base: [br("x/y.md")],
      })
    );
    assert.equal(
      withEmptyFolder.skipped.find((s) => s.key === "x")?.reason,
      "type_conflict"
    );

    const noFolder = applySkipRules(
      input({
        remote: { ...emptyRemote(), files: [rf("x")] },
        base: [br("x/y.md")],
      })
    );
    assert.deepEqual(noFolder.skipped, []);
    assert.deepEqual(
      noFolder.remote.map((f) => f.key),
      ["x"]
    );
    assert.deepEqual(
      noFolder.base.map((b) => b.key),
      ["x/y.md"]
    );
  });

  it("never overwrites or deletes a live file when local listing briefly misses it (case-insensitive FS)", async () => {
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const dev = makeSyncDevice({
      bucket,
      clock,
      vaultId: "ci",
      caseInsensitive: true,
    });
    dev.local.put("Note.md", "original");
    dev.local.put("other.md", "other");
    await dev.run();
    // Remote replaces Note.md with lowercase note.md (different content).
    bucket.externalDelete("Note.md");
    bucket.externalWrite("note.md", "remote-new");
    // Local listing briefly hides Note.md even though it is still on disk.
    dev.local.hideFromList(["Note.md"]);

    const r1 = await dev.run();
    // On a case-insensitive FS, stat("note.md") sees Note.md and refuses download_create.
    assert.equal(r1.countsBySkipReason.local_changed_during_sync, 1);
    assert.equal(dev.local.content("Note.md"), "original");
    assert.equal(dev.local.trashBin.length, 0);
    assert.equal(bucket.content("note.md"), "remote-new");

    // Next run, listing recovers: both spellings are live, so case_conflict protects both.
    dev.local.hiddenFromList.clear();
    const r2 = await dev.run();
    assert.equal(r2.countsBySkipReason.case_conflict, 2);
    assert.equal(dev.local.content("Note.md"), "original");
    assert.equal(bucket.content("note.md"), "remote-new");
  });

  it("never overwrites or deletes a live file when local listing briefly misses it (normalising NFD FS)", async () => {
    const nfc = "caf\u00e9.md";
    const nfd = "cafe\u0301.md";
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const dev = makeSyncDevice({
      bucket,
      clock,
      vaultId: "nfd",
      normalize: "NFD",
    });
    dev.local.put(nfd, "original");
    dev.local.put("other.md", "other");
    await dev.run();
    bucket.externalDelete(nfd);
    bucket.externalWrite(nfc, "remote-new");
    dev.local.hideFromList([nfd]);

    const r1 = await dev.run();
    assert.equal(r1.countsBySkipReason.local_changed_during_sync, 1);
    assert.equal(dev.local.content(nfd), "original");
    assert.equal(dev.local.trashBin.length, 0);

    dev.local.hiddenFromList.clear();
    const r2 = await dev.run();
    assert.equal(r2.countsBySkipReason.case_conflict, 2);
    assert.equal(dev.local.content(nfd), "original");
    assert.equal(bucket.content(nfc), "remote-new");
  });

  it("never overwrites or deletes a live file when remote listing briefly misses it", async () => {
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const dev = makeSyncDevice({ bucket, clock, vaultId: "rm" });
    dev.local.put("Note.md", "original");
    dev.local.put("other.md", "other");
    await dev.run();
    // User replaces Note.md with note.md locally while remote listing briefly misses Note.md.
    dev.local.rename("Note.md", "note.md", clock.advance(5000));
    dev.local.put("note.md", "local-new", clock.now());
    const origList = dev.remote.list.bind(dev.remote);
    dev.remote.list = async (s) => {
      const l = await origList(s);
      return { ...l, files: l.files.filter((f) => f.key !== "Note.md") };
    };

    await dev.run();
    // S3 is case-sensitive: remote Note.md is untouched.
    assert.equal(bucket.content("Note.md"), "original");
    assert.equal(bucket.content("note.md"), "local-new");

    // Next run sees both spellings on remote: case_conflict protects both.
    dev.remote.list = origList;
    const r2 = await dev.run();
    assert.equal(r2.countsBySkipReason.case_conflict, 2);
    assert.equal(bucket.content("Note.md"), "original");
    assert.equal(bucket.content("note.md"), "local-new");
  });

  it("never overwrites a live file when local listing briefly misses a file that conflicts with a remote folder", async () => {
    const clock = new SyncClock();
    const bucket = new RemoteBucket(clock);
    const dev = makeSyncDevice({ bucket, clock, vaultId: "tf" });
    dev.local.put("x", "original");
    dev.local.put("other.md", "other");
    await dev.run();
    bucket.externalDelete("x");
    bucket.externalWrite("x/y.md", "inside");
    dev.local.hideFromList(["x"]);

    await dev.run();
    // SyncMemLocal allows "x" and "x/y.md" side by side (real filesystems reject ENOTDIR),
    // so assert the live file "x" is neither overwritten nor deleted either way.
    assert.equal(dev.local.content("x"), "original");
    assert.equal(dev.local.trashBin.length, 0);

    dev.local.hiddenFromList.clear();
    const r2 = await dev.run();
    assert.equal(r2.countsBySkipReason.type_conflict, 2);
    assert.equal(dev.local.content("x"), "original");

    // Reverse: local folder x/ with hidden x/y.md vs remote file x.
    // SyncMemLocal.write refuses to overwrite the folder.
    const clock2 = new SyncClock();
    const bucket2 = new RemoteBucket(clock2);
    const dev2 = makeSyncDevice({
      bucket: bucket2,
      clock: clock2,
      vaultId: "tf2",
    });
    dev2.local.put("x/y.md", "inside");
    dev2.local.put("other.md", "other");
    await dev2.run();
    bucket2.externalDelete("x/y.md");
    bucket2.externalWrite("x", "remote-file");
    dev2.local.hideFromList(["x/y.md"]);
    const r3 = await dev2.run();
    // Folder x/ is still in local.folders, so rule 15 still catches type_conflict.
    assert.equal(r3.countsBySkipReason.type_conflict, 1);
    assert.equal(dev2.local.content("x/y.md"), "inside");
    assert.equal(dev2.local.content("x"), undefined);
  });

  it("works in all three modes and incomplete first-sync mode without deleting live files", async () => {
    for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
      const clock = new FakeClock();
      const remote = new MemRemote(clock);
      const A = makeDevice(clock, remote);
      const B = makeDevice(clock, remote);
      A.local.put("Note.md", "text");
      A.local.put("other.md", "other");
      await sync(A);
      await sync(B);
      // Force incomplete first-sync state (meta exists with same hash, no firstSyncCompletedAtMs).
      const meta = (await B.history.loadMeta("v1"))!;
      delete meta.firstSyncCompletedAtMs;
      await B.history.saveMeta(meta);

      A.local.files.delete("Note.md");
      await sync(A);
      clock.advance(5000);
      A.local.put("note.md", "text");
      await sync(A);
      B.local.files.delete("Note.md");

      const r = await sync(B, mode);
      assert.equal(r.countsBySkipReason.case_conflict, undefined, mode);
      assert.equal(r.countsByAction.delete_local, undefined, mode);
      assert.equal(r.countsByAction.delete_remote, undefined, mode);
      assert.equal(r.countsByAction.prune_base, 1, mode);
      if (mode === "push") {
        assert.equal(B.local.text("note.md"), undefined, mode);
        assert.equal(remote.text("note.md"), "text", mode);
      } else {
        assert.equal(B.local.text("note.md"), "text", mode);
      }
    }
  });

  it("leaves two live spellings skipped", () => {
    const out = applySkipRules(
      input({
        local: { files: [lf("note.md")], folders: [] },
        remote: { ...emptyRemote(), files: [rf("NOTE.md")] },
        base: [br("Note.md")],
      })
    );
    assert.deepEqual(
      out.skipped.map((s) => [s.key, s.reason]),
      [
        ["NOTE.md", "case_conflict"],
        ["note.md", "case_conflict"],
      ]
    );
    assert.deepEqual(
      out.base.map((b) => b.key),
      ["Note.md"]
    );
  });
});
