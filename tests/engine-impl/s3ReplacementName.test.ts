import { Cipher } from "@fyears/rclone-crypt";
import { strict as assert } from "assert";
import { S3RemoteStore } from "../../src/sync/adapters/s3Remote";

describe("Engine impl: S3 adapter and U+FFFD in file names", () => {
  it("lists a file whose own name holds U+FFFD, as this device uploaded it", async () => {
    const real = new Cipher("base64");
    await real.key("pw", "");
    const stored: string[] = [];
    const store = new S3RemoteStore(
      {
        s3Endpoint: "s3.example.invalid",
        s3Region: "r",
        s3AccessKeyID: "AKFAKE",
        s3SecretAccessKey: "fake",
        s3BucketName: "bucket",
        remotePrefix: "vault/",
      },
      "pw",
      "rclone-base64",
      {
        client: {
          send: async (cmd: any) => {
            if (cmd.constructor.name === "PutObjectCommand") {
              stored.push(cmd.input.Key);
              return { ETag: '"e"' };
            }
            return {
              $metadata: { httpStatusCode: 200 },
              IsTruncated: false,
              Contents: stored.map((Key) => ({
                Key,
                Size: 33,
                ETag: '"e"',
                LastModified: new Date(0),
              })),
            };
          },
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
    // as left behind by an archive or a web page with a broken character set
    const key = "Caf\uFFFD/r\uFFFDsum\uFFFD.md";
    await store.write(key, new ArrayBuffer(1), {
      mtimeMs: 1,
      ctimeMs: 1,
      expect: { kind: "absent" },
    });
    const l = await store.list();
    assert.deepEqual(
      l.files.map((f) => f.key),
      [key]
    );
  });
});
