import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCommonJs } from "../src/cjs.ts";

test("flags CommonJS entries and leaves ESM alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pop-cjs-"));
  try {
    await mkdir(join(dir, "cjs@1.0.0"), { recursive: true });
    await mkdir(join(dir, "esm@1.0.0"), { recursive: true });
    await writeFile(
      join(dir, "cjs@1.0.0/index.js"),
      "const ms = require('ms');\nmodule.exports = ms;\n"
    );
    await writeFile(
      join(dir, "esm@1.0.0/index.js"),
      "import x from './x.js';\nexport default x;\n"
    );

    const found = await findCommonJs(
      {
        cjs: "/cat/cjs@1.0.0/index.js",
        esm: "/cat/esm@1.0.0/index.js",
        elsewhere: "https://example.com/thing.js",
      },
      dir,
      "/cat/"
    );

    assert.equal(found.length, 1);
    assert.match(found[0], /^cjs /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
