import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const root = join(import.meta.dir, "..", "..", "..");
const here = import.meta.dir;

describe("upload URL pin", () => {
  test("recorded bytes are not sent to a host the reservation names", () => {
    const dir = mkdtempSync(join(tmpdir(), "upload-pin-"));
    const object = join(dir, "rebind.so");
    const cert = join(dir, "cert.pem");
    const key = join(dir, "key.pem");
    const flag = join(dir, "flag");
    execFileSync("cc", [
      "-shared",
      "-fPIC",
      "-o",
      object,
      join(here, "fixtures/rebind-lookup.c"),
      "-ldl",
    ]);
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=store.invalid",
      "-addext",
      "subjectAltName=DNS:store.invalid",
    ]);
    const result = spawnSync(process.execPath, [join(here, "upload-url-pin.drive.ts")], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        LD_PRELOAD: object,
        NODE_EXTRA_CA_CERTS: cert,
        PIN_CERT: cert,
        PIN_KEY: key,
        REBIND_FLAG: flag,
        REBIND_HOST: "origin.hue.test",
        REBIND_FIRST: "127.0.0.1",
        REBIND_REST: "127.0.0.2",
        REBIND_ALWAYS_HOST: "store.invalid",
        REBIND_ALWAYS_IP: "127.0.0.2",
      },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(0);
  });
});
