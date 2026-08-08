/**
 * What a bundler is allowed to touch, and the two plugins that say so. Getting
 * it wrong is silent — a second copy of a module works fine until something
 * asks it to be a singleton — so check the answer for each kind of specifier,
 * then check each plugin still gives that answer to its own bundler.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build as esbuildIt } from "esbuild";
import { build } from "../src/index.ts";
import { externals } from "../src/externals.ts";
import vite from "../src/vite.ts";
import esbuild from "../src/esbuild.ts";

const CATALOG = "automerge:6iXwddwF9cwrjmM5yqp2xUENxUY";
const PREFIX = `/${encodeURIComponent(CATALOG)}/`;

let dir: string;

async function json(at: string, name: string, value: object) {
  await mkdir(at, { recursive: true });
  await writeFile(join(at, name), JSON.stringify(value, null, 2));
}

/** A dependency, installed, with one file in it. */
async function dep(at: string, name: string, version: string, body: string) {
  const where = join(at, "node_modules", name);
  await json(where, "package.json", {
    name,
    version,
    type: "module",
    exports: { ".": "./index.js" },
  });
  await writeFile(join(where, "index.js"), body);
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pop-externals-"));
  await json(dir, "package.json", {
    name: "tool",
    type: "module",
    patchwork: { catalog: CATALOG },
    dependencies: {
      shared: "^1.0.0",
      own: "^2.0.0",
      inlined: "^3.0.0",
      "@automerge/automerge-repo": "^2.0.0",
    },
  });
  await json(dir, "pop.json", {
    imports: { catalog: ["shared"], local: ["own"] },
  });
  await dep(dir, "shared", "1.0.0", "export const shared = 1;\n");
  await dep(dir, "own", "2.0.0", "export const own = 2;\n");
  await dep(dir, "inlined", "3.0.0", "export const inlined = 3;\n");
  await dep(dir, "@automerge/automerge-repo", "2.0.0", "export const Repo = 1;\n");

  await writeFile(join(dir, "local.js"), `export const local = "local-source"\n`);
  await writeFile(
    join(dir, "entry.js"),
    `import { shared } from "shared"\n` +
      `import { local } from "./local.js"\n` +
      `export default [shared, local]\n`
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the catalog keeps what it resolved, subpaths included", async () => {
  const { match } = externals(await build({ root: dir }));
  assert.equal(match("shared"), true);
  assert.equal(match("shared/lib/thing.js"), true);
});

test("a local package resolves from the build directory, so it stays bare", async () => {
  const result = await build({ root: dir });
  assert.equal(externals(result).match("own"), true);
  assert.match(result.imports["own"], /^\.\/packages\/own@2\.0\.0\//);
});

test("the page keeps what it provides", async () => {
  const { match } = externals(await build({ root: dir }));
  assert.equal(match("@automerge/automerge-repo"), true);
  assert.equal(match("node:path"), true);
});

test("everything else is the bundle's business", async () => {
  const result = await build({ root: dir });
  const { match } = externals(result);
  // the default: not catalogued, not in the map, inlined by the bundler
  assert.ok(result.bundled.includes("inlined"));
  assert.ok(!("inlined" in result.imports));
  assert.equal(match("inlined"), false);
  assert.equal(match("./tool.ts"), false);
  assert.equal(match("/abs/tool.ts"), false);
  assert.equal(match("never-heard-of-it"), false);
});

test("esbuild: the catalogued import stays bare, our own source comes in", async () => {
  const result = await esbuildIt({
    entryPoints: ["entry.js"],
    absWorkingDir: dir,
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [esbuild()],
  });

  const output = result.outputFiles[0].text;
  assert.match(output, /from "shared"/, "the catalog resolves this one");
  assert.match(output, /local-source/, "our own module is bundled");
});

test("esbuild: writes imports.json and the local packages into the outdir", async () => {
  const outdir = join(dir, "out");
  const result = await esbuildIt({
    entryPoints: ["entry.js"],
    absWorkingDir: dir,
    outdir,
    bundle: true,
    format: "esm",
    logLevel: "silent",
    plugins: [esbuild()],
  });

  const written = JSON.parse(await readFile(join(outdir, "imports.json"), "utf-8"));
  assert.equal(written["shared"], `${PREFIX}shared@1.0.0/index.js`);
  assert.equal(written["own"], "./packages/own@2.0.0/index.js");
  assert.ok(await readFile(join(outdir, "packages/own@2.0.0/index.js"), "utf-8"));
  assert.match(result.warnings[0].text, /doesn't export "\.\/imports\.json"/);

  await rm(outdir, { recursive: true, force: true });
});

function context() {
  const warnings: string[] = [];
  return { warnings, warn: (message: string) => warnings.push(message) };
}

test("vite: externalises without losing the config's own list", async () => {
  const plugin = vite({ root: dir, external: ["extra"] });
  const config = await plugin.config({
    root: dir,
    build: { rollupOptions: { external: ["theirs"] } },
  });
  const external = config.build.rollupOptions.external as (
    id: string,
    importer: string | undefined,
    resolved: boolean
  ) => boolean;

  assert.equal(external("shared", undefined, false), true);
  assert.equal(external("extra", undefined, false), true);
  assert.equal(external("theirs", undefined, false), true);
  assert.equal(external("inlined", undefined, false), false);
  // a resolved id is a file, not a specifier
  assert.equal(external("shared", undefined, true), false);
  assert.ok(config.optimizeDeps.exclude.includes("shared"));
});

test("vite: writes imports.json into the build directory, with a warning", async () => {
  const plugin = vite({ root: dir });
  await plugin.config({ root: dir });
  plugin.configResolved({ root: dir, build: { outDir: "built" } });

  const ctx = context();
  await plugin.writeBundle.call(ctx);

  const written = JSON.parse(await readFile(join(dir, "built/imports.json"), "utf-8"));
  assert.equal(written["own"], "./packages/own@2.0.0/index.js");
  assert.ok(await readFile(join(dir, "built/packages/own@2.0.0/index.js"), "utf-8"));
  assert.match(ctx.warnings[0], /Add "\.\/imports\.json": "\.\/built\/imports\.json"/);

  await rm(join(dir, "built"), { recursive: true, force: true });
});

test("vite: imports false writes nothing", async () => {
  const plugin = vite({ root: dir, imports: false });
  await plugin.config({ root: dir });
  plugin.configResolved({ root: dir, build: { outDir: "quiet" } });
  await plugin.writeBundle.call(context());

  await assert.rejects(() => readFile(join(dir, "quiet/imports.json"), "utf-8"));
});
