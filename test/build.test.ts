import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, write } from "../src/index.ts";

let dir: string;

async function pkg(
  at: string,
  json: Record<string, unknown>,
  files: Record<string, string> = {}
) {
  await mkdir(at, { recursive: true });
  await writeFile(join(at, "package.json"), JSON.stringify(json, null, 2));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(at, name), body);
  }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pop-"));
  const nm = join(dir, "node_modules");

  // a -> c@^1, b -> c@^2 (nested). both versions installed, pnpm-style.
  await pkg(dir, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { a: "^1.0.0", b: "^1.0.0", sideboard: "automerge:xyz" },
  });
  await pkg(
    join(nm, "a"),
    {
      name: "a",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.js" },
      dependencies: { c: "^1.0.0" },
    },
    { "index.js": 'import {c} from "c";\nexport const a = () => c();\n' }
  );
  await pkg(
    join(nm, "b"),
    {
      name: "b",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.js", "./deep": "./deep.js" },
      dependencies: { c: "^2.0.0" },
    },
    {
      "index.js": 'import {c} from "c";\nexport const b = () => c();\n',
      "deep.js": "export const deep = 1;\n",
    }
  );
  await pkg(
    join(nm, "c"),
    { name: "c", version: "1.5.0", type: "module", exports: { ".": "./index.js" } },
    { "index.js": 'export const c = () => "c1";\n' }
  );
  await pkg(
    join(nm, "b", "node_modules", "c"),
    { name: "c", version: "2.1.0", type: "module", exports: { ".": "./index.js" } },
    { "index.js": 'export const c = () => "c2";\n' }
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("materialises both versions of a nested conflict", async () => {
  const result = await build({
    root: dir,
    catalogDir: join(dir, "catalog"),
    catalogPath: "/automerge%3Acat/",
  });
  assert.ok(result.added.includes("c@1.5.0"));
  assert.ok(result.added.includes("c@2.1.0"));
});

test("skips automerge: dependencies", async () => {
  const result = await build({
    root: dir,
    catalogDir: join(dir, "catalog"),
    catalogPath: "/automerge%3Acat/",
  });
  assert.ok(!result.targets.includes("sideboard"));
  assert.ok(!("sideboard" in result.imports));
});

test("imports are the package's own pins, resolved to entry files", async () => {
  const { imports } = await build({
    root: dir,
    catalogDir: join(dir, "catalog"),
    catalogPath: "/automerge%3Acat/",
  });
  assert.equal(imports["a"], "/automerge%3Acat/a@1.0.0/index.js");
  assert.equal(imports["b"], "/automerge%3Acat/b@1.0.0/index.js");
});

test("the conflict is expressed as a scope, not a second import", async () => {
  const { scopes } = await build({
    root: dir,
    catalogDir: join(dir, "catalog"),
    catalogPath: "/automerge%3Acat/",
  });
  assert.equal(
    scopes["/automerge%3Acat/"]?.["c"],
    "/automerge%3Acat/c@1.5.0/index.js"
  );
  assert.equal(
    scopes["/automerge%3Acat/b@1.0.0/"]?.["c"],
    "/automerge%3Acat/c@2.1.0/index.js"
  );
});

test("a second build reuses the catalog and adds nothing", async () => {
  const catalogDir = join(dir, "catalog");
  await build({ root: dir, catalogDir, catalogPath: "/automerge%3Acat/" });
  const again = await build({ root: dir, catalogDir, catalogPath: "/automerge%3Acat/" });
  assert.deepEqual(again.added, []);
});

test("write puts scopes in the catalog and imports in the package", async () => {
  const catalogDir = join(dir, "catalog");
  const result = await build({ root: dir, catalogDir, catalogPath: "/automerge%3Acat/" });
  await write(result, { root: dir, catalogDir });

  const imports = JSON.parse(await readFile(join(dir, "imports.json"), "utf-8"));
  const scopes = JSON.parse(await readFile(join(catalogDir, "scopes.json"), "utf-8"));

  assert.ok("a" in imports);
  assert.ok(!("imports" in scopes), "the catalog must not carry global imports");
  assert.ok(Object.keys(scopes).every((k) => k.startsWith("/automerge%3Acat/")));
});
