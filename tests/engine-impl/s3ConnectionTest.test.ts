import { Cipher } from "@fyears/rclone-crypt";
import { strict as assert } from "assert";
import { FakeFs } from "../../src/fsAll";
import { S3RemoteStore } from "../../src/sync/adapters/s3Remote";

/** The connectivity check over a bucket whose connection drops after the upload. */
class DroppingFs extends FakeFs {
  kind = "mem";
  readonly keys = new Set<string>();
  async mkdir(key: string): Promise<any> {
    return { key };
  }
  async writeFile(key: string): Promise<any> {
    this.keys.add(key);
    return { key };
  }
  async readFile(): Promise<ArrayBuffer> {
    throw new Error("connection lost");
  }
  async rm(): Promise<void> {
    throw new Error("connection lost");
  }
  walk = async () => [];
  walkPartial = async () => [];
  stat = async () => ({}) as any;
  rename = async () => {};
  checkConnect = async () => this.checkConnectCommonOps();
  getUserDisplayName = async () => "";
  revokeAuth = async () => {};
  allowEmptyFile = () => true;
}

describe("Engine impl: S3 adapter and the connectivity check", () => {
  it("does not take a left-over test file for a vault file or a wrong password", async () => {
    const fs = new DroppingFs();
    assert.equal(await fs.checkConnect(), false);
    assert.equal(fs.keys.size, 1);

    const real = new Cipher("base64");
    await real.key("pw", "");
    for (const password of ["pw", ""]) {
      const own = password === "" ? "a.md" : await real.encryptFileName("a.md");
      const store = new S3RemoteStore(
        {
          s3Endpoint: "s3.example.invalid",
          s3Region: "r",
          s3AccessKeyID: "AKFAKE",
          s3SecretAccessKey: "fake",
          s3BucketName: "bucket",
          remotePrefix: "vault/",
        },
        password,
        "rclone-base64",
        {
          client: {
            send: async () => ({
              $metadata: { httpStatusCode: 200 },
              IsTruncated: false,
              Contents: [own, ...fs.keys].map((k) => ({
                Key: `vault/${k}`,
                Size: 100,
                ETag: '"e"',
                LastModified: new Date(0),
              })),
            }),
          },
          cipher: {
            _encryptName: (n) => real.encryptFileName(n),
            _decryptName: (n) => real.decryptFileName(n),
            _encryptContent: async (c) => c,
            _decryptContent: async (c) => c,
            closeResources: async () => {},
          },
        }
      );
      const l = await store.list();
      assert.deepEqual(
        l.files.map((f) => f.key),
        ["a.md"]
      );
      // an otherwise empty remote must still count as empty, so that it gets its marker
      assert.deepEqual([l.skippedRaw, l.folderMarkers], [[], []]);
    }
  });
});
