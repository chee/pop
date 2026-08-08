import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, writeCatalog, writeImports } from "../src/index.ts";
import { ConfigError } from "../src/config.ts";
import { conflicts } from "../src/pull.ts";

const CATALOG = "automerge:6iXwddwF9cwrjmM5yqp2xUENxUY";
const PREFIX = `/${encodeURIComponent(CATALOG)}/`;

let dir: string;

async function pkg(at: string, json: object, files: Record<string, string> = {}) {
  await mkdir(at, { recursive: true });
  await writeFile(join(at, "package.json"), JSON.stringify(json, null, 2));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(at, name), body);
  }
}

async function popJson(at: string, json: object) {
  await writeFile(join(at, "pop.json"), JSON.stringify(json, null, 2));
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pop-"));
  const nm = join(dir, "node_modules");

  await pkg(dir, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: {
      a: "^1.0.0",
      b: "^1.0.0",
      legacy: "^1.0.0",
      "@automerge/automerge-repo": "^2.0.0",
      sideboard: "automerge:xyz",
    },
    patchwork: { catalog: CATALOG },
  });
  await popJson(dir, { imports: { catalog: ["a", "b", "c", "legacy"] } });

  await pkg(
    join(nm, "a"),
    {
      name: "a",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.js" },
      dependencies: { c: "^1.0.0", "@inkandswitch/patchwork-plugins": "^1.0.0" },
    },
    {
      "index.js":
        'import {c} from "c";\nimport {plug} from "@inkandswitch/patchwork-plugins";\n' +
        "export const a = () => c() + plug;\n",
    }
  );
  await pkg(
    join(nm, "b"),
    { name: "b", version: "1.0.0", type: "module", exports: { ".": "./index.js" }, dependencies: { c: "^2.0.0" } },
    { "index.js": 'import {c} from "c";\nexport const b = () => c();\n' }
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
  // CommonJS, with an external dependency reached through require()
  await pkg(
    join(nm, "legacy"),
    { name: "legacy", version: "1.0.0", main: "./index.js", dependencies: { c: "^1.0.0" } },
    { "index.js": 'const {c} = require("c");\nmodule.exports.hello = () => c();\n' }
  );
  await pkg(join(nm, "@automerge", "automerge-repo"), {
    name: "@automerge/automerge-repo",
    version: "2.0.0",
    type: "module",
    exports: { ".": "./index.js" },
  });
  await writeFile(
    join(nm, "@automerge", "automerge-repo", "index.js"),
    "export const Repo = 1;\n"
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("requires patchwork.catalog", async () => {
  const bare = await mkdtemp(join(tmpdir(), "pop-bare-"));
  await pkg(bare, { name: "x", version: "0.0.0", dependencies: {} });
  await assert.rejects(() => build({ root: bare }), ConfigError);
  await rm(bare, { recursive: true, force: true });
});

test("skips @automerge/* by default and leaves it out of the map", async () => {
  const result = await build({ root: dir });
  assert.ok(result.skipped.includes("@automerge/automerge-repo"));
  assert.ok(!("@automerge/automerge-repo" in result.imports));
  assert.ok(!result.packages.has("@automerge/automerge-repo@2.0.0"));
});

test("skips automerge: dependencies", async () => {
  const result = await build({ root: dir });
  assert.ok(!result.targets.includes("sideboard"));
  assert.ok(!("sideboard" in result.imports));
});

test("imports resolve to entry files under the catalog path", async () => {
  const { imports } = await build({ root: dir });
  assert.equal(imports["a"], `${PREFIX}a@1.0.0/index.js`);
  assert.equal(imports["b"], `${PREFIX}b@1.0.0/index.js`);
});

test("a nested conflict becomes a scope, not a second import", async () => {
  const { scopes } = await build({ root: dir });
  assert.equal(scopes[PREFIX]?.["c"], `${PREFIX}c@1.5.0/index.js`);
  assert.equal(scopes[`${PREFIX}b@1.0.0/`]?.["c"], `${PREFIX}c@2.1.0/index.js`);
});

test("transpiles CommonJS and keeps its dependency external", async () => {
  const result = await build({ root: dir });
  const built = result.files.get("legacy@1.0.0/index.js");
  assert.ok(built, "legacy was materialised");
  const code = built!.content as string;
  assert.match(code, /import \* as __pop\d+ from "c"/);
  assert.doesNotMatch(code, /Dynamic require/);
  assert.ok(result.transpiled.includes("legacy@1.0.0/index.js"));
});

test("reports nothing as CommonJS once transpiled", async () => {
  const { commonjs } = await build({ root: dir });
  assert.deepEqual(commonjs, []);
});

test("each package is its own tree, files are UnixFileEntry shaped", async () => {
  const { catalogTree } = await build({ root: dir });

  const tree = catalogTree.packages.get("a@1.0.0");
  assert.ok(tree, "a@1.0.0 has a tree of its own");
  const entry = tree!.entries["index.js"];
  assert.deepEqual(entry, {
    name: "index.js",
    extension: "js",
    mimeType: "text/javascript",
    content: (entry as any).content,
  });
  assert.match(String((entry as any).content), /export const a/);
});

test("the alias re-exporter is a file in the catalog doc itself", async () => {
  const { catalogTree } = await build({ root: dir });
  const alias = catalogTree.root["a"];
  assert.equal(alias.mimeType, "text/javascript");
  assert.equal(alias.extension, "");
  assert.match(String(alias.content), /export \* from "\.\/a@1\.0\.0\/index\.js"/);
  // the package itself is a separate doc, not a key in this one
  assert.ok(!("a@1.0.0" in catalogTree.root));
});

test("nested directories become nested trees", async () => {
  const nested = await mkdtemp(join(tmpdir(), "pop-nested-"));
  await pkg(nested, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { deep: "^1.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(nested, { imports: { catalog: ["deep"] } });
  await pkg(join(nested, "node_modules", "deep"), {
    name: "deep",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./lib/nested/index.js" },
  });
  await mkdir(join(nested, "node_modules/deep/lib/nested"), { recursive: true });
  await writeFile(
    join(nested, "node_modules/deep/lib/nested/index.js"),
    "export const deep = 1;\n"
  );

  const { catalogTree } = await build({ root: nested });
  const tree = catalogTree.packages.get("deep@1.0.0")!;
  const lib = tree.entries["lib"] as { entries: Record<string, unknown> };
  assert.ok("entries" in lib, "lib is a directory");
  const inner = lib.entries["nested"] as { entries: Record<string, unknown> };
  assert.ok("entries" in inner, "lib/nested is a directory");
  assert.ok("index.js" in inner.entries);
  await rm(nested, { recursive: true, force: true });
});

test("scopes.json is in the catalog doc and holds no global imports", async () => {
  const { catalogTree } = await build({ root: dir });
  const scopes = JSON.parse(String(catalogTree.root["scopes.json"].content));
  assert.equal(catalogTree.root["scopes.json"].mimeType, "application/json");
  assert.ok(!("imports" in scopes));
  assert.ok(Object.keys(scopes).every((k) => k.startsWith(PREFIX)));
});

test("bundle is the default: not catalogued, not in the map", async () => {
  const own = await mkdtemp(join(tmpdir(), "pop-bundle-"));
  await pkg(own, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { c: "^1.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await pkg(
    join(own, "node_modules", "c"),
    { name: "c", version: "1.2.3", type: "module", exports: { ".": "./index.js" } },
    { "index.js": "export const c = 1;\n" }
  );
  const { imports, packages, outgoing, bundled } = await build({ root: own });
  assert.deepEqual(bundled, ["c"]);
  assert.deepEqual(imports, {});
  assert.equal(packages.size, 0, "nothing was materialised");
  // nothing is shared, so nothing can clash with the catalog
  assert.deepEqual([...outgoing.keys()], []);
  await rm(own, { recursive: true, force: true });
});

test("local goes to the build directory, at a relative url", async () => {
  const beside = await mkdtemp(join(tmpdir(), "pop-local-"));
  await pkg(beside, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { c: "^1.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(beside, { imports: { local: ["c"] } });
  await pkg(
    join(beside, "node_modules", "c"),
    { name: "c", version: "1.2.3", type: "module", exports: { ".": "./index.js" } },
    { "index.js": "export const c = 1;\n" }
  );

  const { imports, packages, catalogTree, localFiles } = await build({ root: beside });
  assert.equal(imports["c"], "./packages/c@1.2.3/index.js");
  assert.equal(packages.get("c@1.2.3")?.placement, "local");
  assert.ok(localFiles.has("c@1.2.3/index.js"));
  // it is emitted beside imports.json, so it is not the catalog's to carry
  assert.ok(!catalogTree.packages.has("c@1.2.3"));
  await rm(beside, { recursive: true, force: true });
});

test("a catalogued package is the one that can clash", async () => {
  const shared = await mkdtemp(join(tmpdir(), "pop-shared-"));
  await pkg(shared, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { c: "^1.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(shared, { imports: { catalog: ["c"] } });
  await pkg(
    join(shared, "node_modules", "c"),
    { name: "c", version: "1.2.3", type: "module", exports: { ".": "./index.js" } },
    { "index.js": "export const c = 1;\n" }
  );
  const { packages, outgoing } = await build({ root: shared });
  assert.equal(packages.get("c@1.2.3")?.placement, "catalog");
  assert.deepEqual(outgoing.get("c"), ["1.2.3"]);
  await rm(shared, { recursive: true, force: true });
});

test("works with no pop.json at all", async () => {
  const short = await mkdtemp(join(tmpdir(), "pop-short-"));
  await pkg(short, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: {},
    patchwork: { catalog: CATALOG },
  });
  const { catalog } = await build({ root: short });
  assert.equal(catalog, CATALOG);
  await rm(short, { recursive: true, force: true });
});

test("rejects a malformed pop.json list instead of ignoring it", async () => {
  const bad = await mkdtemp(join(tmpdir(), "pop-bad-"));
  await pkg(bad, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: {},
    patchwork: { catalog: CATALOG },
  });
  await popJson(bad, { imports: { catalog: "c" } });
  await assert.rejects(() => build({ root: bad }), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match(String(error), /imports\.catalog in pop\.json must be an array/);
    return true;
  });
  await rm(bad, { recursive: true, force: true });
});

test("catalog overrides a default skip", async () => {
  const forced = await mkdtemp(join(tmpdir(), "pop-share-"));
  await pkg(forced, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { "@automerge/automerge-repo": "^2.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(forced, { imports: { catalog: ["@automerge/automerge-repo"] } });
  await pkg(
    join(forced, "node_modules", "@automerge", "automerge-repo"),
    { name: "@automerge/automerge-repo", version: "2.0.0", type: "module", exports: { ".": "./index.js" } },
    { "index.js": "export const Repo = 1;\n" }
  );
  const { imports, skipped } = await build({ root: forced });
  assert.deepEqual(skipped, []);
  assert.equal(
    imports["@automerge/automerge-repo"],
    `${PREFIX}@automerge/automerge-repo@2.0.0/index.js`
  );
  await rm(forced, { recursive: true, force: true });
});

test("a catalogued package may import a skipped one", async () => {
  // `a` imports @inkandswitch/patchwork-plugins, which is skipped by default
  // and so never materialised. The page provides it; pop must not try to
  // resolve it, and must not put it in the map.
  const { imports, scopes, packages } = await build({ root: dir });
  assert.ok(!packages.has("@inkandswitch/patchwork-plugins@1.0.0"));
  assert.ok(!("@inkandswitch/patchwork-plugins" in imports));
  for (const scope of Object.values(scopes)) {
    assert.ok(!("@inkandswitch/patchwork-plugins" in scope));
  }
});

test("a package may import a node: builtin", async () => {
  const withNode = await mkdtemp(join(tmpdir(), "pop-node-"));
  await pkg(withNode, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { "reads-files": "^1.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(withNode, { imports: { catalog: ["reads-files"] } });
  await pkg(
    join(withNode, "node_modules", "reads-files"),
    { name: "reads-files", version: "1.0.0", type: "module", exports: { ".": "./index.js" } },
    { "index.js": 'import { readFile } from "node:fs/promises";\nexport default readFile;\n' }
  );
  const { imports } = await build({ root: withNode });
  assert.equal(imports["reads-files"], `${PREFIX}reads-files@1.0.0/index.js`);
  await rm(withNode, { recursive: true, force: true });
});

test("stages a scoped package without writing over its directory", async () => {
  const scoped = await mkdtemp(join(tmpdir(), "pop-scoped-"));
  await pkg(scoped, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: { "@codemirror/state": "^6.0.0" },
    patchwork: { catalog: CATALOG },
  });
  await popJson(scoped, { imports: { catalog: ["@codemirror/*"] } });
  await pkg(
    join(scoped, "node_modules", "@codemirror", "state"),
    {
      name: "@codemirror/state",
      version: "6.7.1",
      type: "module",
      exports: { ".": "./dist/index.js" },
    },
    {}
  );
  await mkdir(join(scoped, "node_modules/@codemirror/state/dist"), {
    recursive: true,
  });
  await writeFile(
    join(scoped, "node_modules/@codemirror/state/dist/index.js"),
    "export const EditorState = 1;\n"
  );

  const result = await build({ root: scoped });
  assert.equal(
    result.imports["@codemirror/state"],
    `${PREFIX}@codemirror/state@6.7.1/dist/index.js`
  );

  const out = join(scoped, "staged");
  await mkdir(out, { recursive: true });
  await writeCatalog(result, out);
  const staged = await readFile(
    join(out, "@codemirror/state@6.7.1/dist/index.js"),
    "utf-8"
  );
  assert.match(staged, /EditorState/);

  await rm(scoped, { recursive: true, force: true });
});

test("conflicts: a version the catalog does not have, when it has another", () => {
  const catalog = new Map([
    ["nanoid", ["5.1.16"]],
    ["debug", ["4.4.3", "4.3.0"]],
    ["mitt", ["3.0.1"]],
  ]);
  const outgoing = new Map([
    ["nanoid", ["5.1.16"]], // same, fine
    ["debug", ["4.3.0"]], // older, but the catalog has it, fine
    ["mitt", ["3.0.2"]], // clash
    ["brand-new", ["1.0.0"]], // not in the catalog at all, fine
  ]);
  assert.deepEqual(conflicts(outgoing, catalog), [
    { name: "mitt", mine: ["3.0.2"], theirs: ["3.0.1"] },
  ]);
});

test("conflicts: nothing to report against an empty catalog", () => {
  const outgoing = new Map([["nanoid", ["5.1.16"]]]);
  assert.deepEqual(conflicts(outgoing, new Map()), []);
});

test("build reports every version it would send, not just the last", async () => {
  const { outgoing } = await build({ root: dir });
  assert.deepEqual(outgoing.get("a"), ["1.0.0"]);
  // both versions of the nested conflict, rather than one clobbering the other
  assert.deepEqual(outgoing.get("c")?.sort(), ["1.5.0", "2.1.0"]);
});

test("writeImports declares the export, once", async () => {
  const declaring = await mkdtemp(join(tmpdir(), "pop-declare-"));
  await pkg(declaring, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: {},
    patchwork: { catalog: CATALOG },
  });
  const result = await build({ root: declaring });

  const first = await writeImports(result, declaring);
  assert.equal(first.added, true);
  const pkgJson = JSON.parse(
    await readFile(join(declaring, "package.json"), "utf-8")
  );
  // The loader only asks for imports.json when a package advertises it
  assert.equal(pkgJson.exports["./imports.json"], "./imports.json");

  const second = await writeImports(result, declaring);
  assert.equal(second.added, false);

  await rm(declaring, { recursive: true, force: true });
});

test("writeImports leaves an existing export alone", async () => {
  const custom = await mkdtemp(join(tmpdir(), "pop-custom-"));
  await pkg(custom, {
    name: "tool",
    version: "0.0.0",
    type: "module",
    dependencies: {},
    exports: { "./imports.json": "./dist/imports.json" },
    patchwork: { catalog: CATALOG },
  });
  const result = await build({ root: custom });
  const { at, added } = await writeImports(result, custom);
  assert.equal(added, false);
  assert.equal(at, "./dist/imports.json");
  const pkgJson = JSON.parse(
    await readFile(join(custom, "package.json"), "utf-8")
  );
  assert.equal(pkgJson.exports["./imports.json"], "./dist/imports.json");
  // and the file itself goes where the export says, not next to package.json
  assert.ok(await readFile(join(custom, "dist/imports.json"), "utf-8"));
  await rm(custom, { recursive: true, force: true });
});
