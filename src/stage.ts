/**
 * `pop cat pack` is for looking at, so it touches nothing you own. It copies
 * the package as pushwork would send it — the same ignore rules, so what you
 * see staged is what would go up — writes `imports.json` into the copy, and
 * puts the catalog next to it:
 *
 *     <stage>/package/   your package, plus the imports.json this build made
 *     <stage>/catalog/   the catalog, flattened onto a filesystem
 */

import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import ignore from "ignore";

const IGNORE_FILE = ".pushworkignore";
const ALWAYS = [".pushwork", ".git", "node_modules"];

async function rules(root: string) {
  const ig = ignore().add(ALWAYS);
  try {
    ig.add(await readFile(join(root, IGNORE_FILE), "utf-8"));
  } catch {
    // no ignore file is the common case
  }
  return ig;
}

/** Copy what pushwork would send, and nothing else. Returns the file count. */
export async function copyPackage(root: string, dest: string): Promise<number> {
  const ig = await rules(root);
  let files = 0;

  async function walk(at: string) {
    for (const entry of await readdir(join(root, at), { withFileTypes: true })) {
      const path = at ? `${at}/${entry.name}` : entry.name;
      if (ig.ignores(entry.isDirectory() ? `${path}/` : path)) continue;
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      await mkdir(dirname(join(dest, path)), { recursive: true });
      await copyFile(join(root, path), join(dest, path));
      files++;
    }
  }

  await mkdir(dest, { recursive: true });
  await walk("");
  return files;
}
