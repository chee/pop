/**
 * The staged copy is meant to be what pushwork would send. If it carried
 * node_modules or the things .pushworkignore names, looking at it would tell
 * you about a package nobody is ever going to see.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyPackage } from "../src/stage.ts";

async function file(root: string, path: string, content = "x") {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), content);
}

test("copies what pushwork would send, and nothing else", async () => {
  const root = await mkdtemp(join(tmpdir(), "pop-stage-"));
  const dest = await mkdtemp(join(tmpdir(), "pop-staged-"));

  await file(root, "package.json", "{}");
  await file(root, "src/tool.js");
  await file(root, "dist/tool.js");
  await file(root, "node_modules/debug/index.js");
  await file(root, ".git/config");
  await file(root, "secrets.env");
  await file(root, ".pushworkignore", "secrets.env\ndist\n");

  const files = await copyPackage(root, dest);

  const copied = new Set<string>();
  async function walk(at: string) {
    for (const entry of await readdir(join(dest, at), { withFileTypes: true })) {
      const path = at ? `${at}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else copied.add(path);
    }
  }
  await walk("");

  assert.deepEqual(
    [...copied].sort(),
    [".pushworkignore", "package.json", "src/tool.js"]
  );
  assert.equal(files, copied.size);

  await rm(root, { recursive: true, force: true });
  await rm(dest, { recursive: true, force: true });
});
