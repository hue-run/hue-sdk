import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const helper = join(dirname(fileURLToPath(import.meta.url)), "cli-login-directory-swap.ts");

function runSwap(mode: "login" | "setup") {
  return spawnSync(process.execPath, [helper, mode], { encoding: "utf8" });
}

test("hue login does not store the pasted key through a project directory replaced after the path check", () => {
  const child = runSwap("login");
  expect({
    status: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
  }).toEqual({ status: 0, stdout: "", stderr: "" });
});

test("setup installation storage does not write through a project directory replaced after the path check", () => {
  const child = runSwap("setup");
  expect({
    status: child.status,
    stdout: child.stdout,
    stderr: child.stderr,
  }).toEqual({ status: 0, stdout: "", stderr: "" });
});
