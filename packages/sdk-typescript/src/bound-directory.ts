import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  openSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";

/**
 * Node has no `openat`, so the working directory stands in for a directory descriptor: relative
 * names resolve inside the directory object the process entered, whatever its path names later.
 * Throws, before `action` runs, when that object is not the one `expected` identified when the
 * caller authorized the path. `action` is synchronous so no other code sees the changed directory.
 */
export function inDirectory<T>(
  directory: string,
  expected: Pick<Stats, "dev" | "ino">,
  action: () => T,
): T {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    const entered = statSync(".");
    if (!entered.isDirectory() || entered.dev !== expected.dev || entered.ino !== expected.ino)
      throw new Error(`Refusing to write in ${directory}: it was replaced after it was checked.`);
    return action();
  } finally {
    process.chdir(previous);
  }
}

/** Creates `name`, which must not exist, with `mode` regardless of the umask, and syncs it. */
export function writeNewFileSync(name: string, contents: string, mode: number): void {
  const descriptor = openSync(
    name,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  try {
    writeFileSync(descriptor, contents, "utf8");
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
