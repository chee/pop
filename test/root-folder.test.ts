/**
 * A document "create new" makes is linked at the top of the account's root
 * folder, through the page's `window.patchwork`, as the sidebar's "new" does.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { linkInRootFolder } from "../src/patchwork/catalogs.ts";

type Folder = { docs?: Array<Record<string, unknown>> };

/** A page whose root folder is `folder`, recording what was looked up. */
function withPage(folder: Folder | undefined, run: (found: string[]) => Promise<void>) {
  const found: string[] = [];
  const g = globalThis as { window?: unknown };
  const had = "window" in g;
  const before = g.window;
  g.window = {
    patchwork: {
      account: { doc: () => (folder ? { rootFolderUrl: "automerge:root" } : {}) },
      repo: {
        find: (url: string) => {
          found.push(url);
          return Promise.resolve({ change: (fn: (doc: Folder) => void) => fn(folder!) });
        },
      },
    },
  };
  return run(found).finally(() => {
    if (had) g.window = before;
    else delete g.window;
  });
}

const created = { url: "automerge:new" as never, name: "a fresh thing", type: "thing" };

test("a new document goes at the top of the root folder", async () => {
  const folder: Folder = { docs: [{ name: "older", type: "essay", url: "automerge:old" }] };
  await withPage(folder, async (found) => {
    await linkInRootFolder(created);
    assert.deepEqual(found, ["automerge:root"]);
  });
  assert.deepEqual(folder.docs, [
    { name: "a fresh thing", type: "thing", url: "automerge:new" },
    { name: "older", type: "essay", url: "automerge:old" },
  ]);
});

test("a root folder with no docs list gets one", async () => {
  const folder: Folder = {};
  await withPage(folder, () => linkInRootFolder(created));
  assert.deepEqual(folder.docs, [{ name: "a fresh thing", type: "thing", url: "automerge:new" }]);
});

test("a page with no root folder is left alone", async () => {
  await withPage(undefined, async (found) => {
    await linkInRootFolder(created);
    assert.deepEqual(found, []);
  });
});
