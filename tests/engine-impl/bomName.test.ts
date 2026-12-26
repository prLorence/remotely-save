import { Cipher } from "@fyears/rclone-crypt";
import { strict as assert } from "assert";
import { CipherRclone } from "../../src/encryptRClone";
import { S3RemoteStore } from "../../src/sync/adapters/s3Remote";
import { runSync } from "../../src/sync/engine";
import type { SyncMode } from "../../src/sync/types";
import {
  ctx,
  defaultSettings,
  FakeClock,
  MemHistory,
  MemLocal,
  nodeHasher,
} from "./fakes";

const PASSWORD = "fake password";
const WORKER_FILE = require.resolve("../../src/encryptRClone.worker");

class FakeWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onmessageerror: ((event: any) => void) | null = null;
  private readonly scope: any;

  constructor() {
    this.scope = {
      onmessage: null,
      postMessage: (data: any, transfer: any[] = []) => {
        const copy = structuredClone(data, { transfer });
        setImmediate(() => this.onmessage?.({ data: copy }));
      },
    };
    const g = globalThis as any;
    const before = Object.getOwnPropertyDescriptor(g, "self");
    Object.defineProperty(g, "self", {
      value: this.scope,
      configurable: true,
      writable: true,
    });
    delete require.cache[WORKER_FILE];
    require(WORKER_FILE);
    if (before === undefined) {
      delete g.self;
    } else {
      Object.defineProperty(g, "self", before);
    }
  }

  postMessage(data: any, transfer: any[] = []) {
    const copy = structuredClone(data, { transfer });
    setImmediate(() => this.scope.onmessage({ data: copy }));
  }

  terminate() {}
}

interface StoredObj {
  body: Uint8Array;
  etag: string;
  lastModified: Date;
  metadata: Record<string, string>;
}

const makeS3 = () => {
  const objects = new Map<string, StoredObj>();
  let seq = 0;
  const notFound = () => {
    const e = new Error("NotFound") as Error & {
      name: string;
      $metadata: { httpStatusCode: number };
    };
    e.name = "NotFound";
    e.$metadata = { httpStatusCode: 404 };
    return e;
  };
  const client = {
    send: async (cmd: any) => {
      const name = cmd.constructor.name;
      const key = cmd.input.Key as string;
      if (name === "PutObjectCommand") {
        seq++;
        const etag = `"e${seq}"`;
        objects.set(key, {
          body: new Uint8Array(cmd.input.Body),
          etag,
          lastModified: new Date(1_700_000_000_000),
          metadata: Object.fromEntries(
            Object.entries(cmd.input.Metadata ?? {}).map(([k, v]) => [
              k.toLowerCase(),
              String(v),
            ])
          ),
        });
        return { ETag: etag };
      }
      if (name === "HeadObjectCommand") {
        const o = objects.get(key);
        if (o === undefined) {
          throw notFound();
        }
        return {
          ETag: o.etag,
          ContentLength: o.body.byteLength,
          LastModified: o.lastModified,
          Metadata: o.metadata,
        };
      }
      if (name === "GetObjectCommand") {
        const o = objects.get(key);
        if (o === undefined) {
          throw notFound();
        }
        return {
          ETag: o.etag,
          ContentLength: o.body.byteLength,
          LastModified: o.lastModified,
          Metadata: o.metadata,
          Body: o.body,
        };
      }
      if (name === "DeleteObjectCommand") {
        objects.delete(key);
        return {};
      }
      if (name === "ListObjectsV2Command") {
        const prefix = (cmd.input.Prefix as string | undefined) ?? "";
        const contents = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([Key, o]) => ({
            Key,
            Size: o.body.byteLength,
            ETag: o.etag,
            LastModified: o.lastModified,
          }));
        return {
          $metadata: { httpStatusCode: 200 },
          IsTruncated: false,
          Contents: contents,
        };
      }
      throw new Error(`unexpected command ${name}`);
    },
  };
  const makeRemote = () => {
    const cipher = new CipherRclone(
      PASSWORD,
      new FakeWorker() as unknown as Worker
    );
    const store = new S3RemoteStore(
      {
        s3Endpoint: "s3.example.invalid",
        s3Region: "r",
        s3AccessKeyID: "AKFAKE",
        s3SecretAccessKey: "fake",
        s3BucketName: "bucket",
        remotePrefix: "vault/",
      },
      PASSWORD,
      "rclone-base64",
      {
        client,
        cipher: {
          _encryptName: (n) => cipher.encryptName(n),
          _decryptName: (n) => cipher.decryptName(n),
          _encryptContent: (c) => cipher.encryptContent(c),
          _decryptContent: (c) => cipher.decryptContent(c),
          closeResources: () => cipher.close(),
        },
      }
    );
    return { store, cipher };
  };
  return { objects, makeRemote };
};

describe("Engine impl: U+FEFF at the start of an encrypted name segment", () => {
  it("syncs round trip and second sync is a clean no-op in all modes", async () => {
    const { objects, makeRemote } = makeS3();
    const { store, cipher } = makeRemote();
    const clock = new FakeClock();
    const local = new MemLocal(clock);
    const history = new MemHistory();
    const ports = { local, remote: store, history, clock, hasher: nodeHasher };
    const names = ["\uFEFFnote.md", "\uFEFFdir/\uFEFFsub.md", "note.md"];
    for (const k of names) {
      local.put(k, `body of ${k}`);
    }

    try {
      const r1 = await runSync(ports, defaultSettings(), ctx(), {
        dryRun: false,
      });
      assert.equal(r1.status, "ok", r1.abortReason);
      assert.equal(r1.countsByAction.upload_create, names.length);

      // Existing bucket naming is unchanged: keys match raw @fyears/rclone-crypt.
      const raw = await new Cipher("base64").key(PASSWORD, "");
      for (const k of names) {
        const expectedKey = `vault/${await raw.encryptFileName(k)}`;
        assert.ok(objects.has(expectedKey), `missing raw key for ${k}`);
      }

      const listed = await store.list();
      assert.deepEqual(
        listed.files.map((f) => f.key).sort(),
        [...names].sort()
      );
      assert.deepEqual(listed.duplicates, []);

      for (const mode of ["bidirectional", "pull", "push"] as SyncMode[]) {
        const writesBefore = local.calls.write ?? 0;
        const trashesBefore = local.calls.trash ?? 0;
        const r2 = await runSync(
          ports,
          defaultSettings({ syncDirection: mode }),
          ctx(),
          { dryRun: false }
        );
        assert.equal(r2.status, "ok", `${mode}: ${r2.abortReason}`);
        assert.equal(r2.countsByAction.upload_create, undefined, mode);
        assert.equal(r2.countsByAction.upload_overwrite, undefined, mode);
        assert.equal(r2.countsByAction.download_create, undefined, mode);
        assert.equal(r2.countsByAction.download_overwrite, undefined, mode);
        assert.equal(r2.countsByAction.delete_local, undefined, mode);
        assert.equal(r2.countsByAction.delete_remote, undefined, mode);
        assert.equal(local.calls.write ?? 0, writesBefore, mode);
        assert.equal(local.calls.trash ?? 0, trashesBefore, mode);
      }
    } finally {
      cipher.close();
    }
  });

  it("reads an existing bucket object whose name starts with U+FEFF without re-uploading", async () => {
    const { objects, makeRemote } = makeS3();
    const raw = await new Cipher("base64").key(PASSWORD, "");
    const key = "\uFEFFexisting.md";
    const plain = new TextEncoder().encode("hello");
    const encName = await raw.encryptFileName(key);
    const encBody = await raw.encryptData(plain, undefined);
    objects.set(`vault/${encName}`, {
      body: encBody,
      etag: '"e1"',
      lastModified: new Date(1_700_000_000_000),
      metadata: { mtime: "1700000000", ctime: "1700000000" },
    });

    const { store, cipher } = makeRemote();
    const clock = new FakeClock(1_700_000_000_000);
    const local = new MemLocal(clock);
    const history = new MemHistory();
    const ports = { local, remote: store, history, clock, hasher: nodeHasher };
    local.put(key, "hello", 1_700_000_000_000);

    try {
      const r = await runSync(ports, defaultSettings(), ctx(), {
        dryRun: false,
      });
      assert.equal(r.status, "ok", r.abortReason);
      assert.equal(r.countsByAction.adopt, 1);
      assert.equal(r.countsByAction.upload_create, undefined);
      assert.equal(r.countsByAction.download_create, undefined);
      assert.equal(local.text(key), "hello");
    } finally {
      cipher.close();
    }
  });
});
