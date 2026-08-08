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
import { build } from "esbuild";
import { externals } from "../src/externals.ts";
import vite from "../src/vite.ts";
import esbuild from "../src/esbuild.ts";

const CATALOG = "automerge:6iXwddwF9cwrjmM5yqp2xUENxUY";
const PREFIX = `/${encodeURIComponent(CATALOG)}/`;

let dir: string;

async function json(name: string, value: object) {
  await writeFile(join(dir, name), JSON.stringify(value, null, 2));
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "pop-vite-"));
  await json("package.json", {
    name: "tool",
    type: "module",
    patchwork: { catalog: CATALOG },
    dependencies: {
      debug: "^4.4.3",
      "@automerge/automerge-repo": "^2.0.0",
      "left-pad": "^1.0.0",
    },
  });
  await json("pop.json", { catalog: { skip: ["left-pad"] } });
  await json("imports.json", { debug: `${PREFIX}debug@4.4.3/src/browser.js` });
  await writeFile(join(dir, "local.js"), `export const local = "local-source"\n`);
  await writeFile(
    join(dir, "entry.js"),
    `import debug from "debug"\n` +
      `import { local } from "./local.js"\n` +
      `export default debug(local)\n`
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the catalog keeps what imports.json names, subpaths included", async () => {
  const { match } = await externals(dir);
  assert.equal(match("debug"), true);
  assert.equal(match("debug/src/browser.js"), true);
});

test("the page keeps what it provides", async () => {
  const { match } = await externals(dir);
  assert.equal(match("@automerge/automerge-repo"), true);
  assert.equal(match("left-pad"), true);
  assert.equal(match("node:path"), true);
});

test("our own source is the bundle's business", async () => {
  const { match } = await externals(dir);
  assert.equal(match("./tool.ts"), false);
  assert.equal(match("/abs/tool.ts"), false);
  // not catalogued and not provided: nothing will resolve it at runtime
  assert.equal(match("uncatalogued"), false);
});

test("without an imports.json the dependencies stand in", async () => {
  const bare = await mkdtemp(join(tmpdir(), "pop-vite-"));
  await writeFile(
    join(bare, "package.json"),
    JSON.stringify({ dependencies: { debug: "^4.4.3" } })
  );
  const { match, names } = await externals(bare);
  assert.equal(match("debug"), true);
  assert.deepEqual(names, ["debug"]);
  await rm(bare, { recursive: true, force: true });
});

test("vite: externalises without losing the config's own list", async () => {
  const plugin = vite({ root: dir, external: ["extra"] });
  const config = await plugin.config({
    build: { rollupOptions: { external: ["theirs"] } },
  });
  const external = config.build.rollupOptions.external as (
    id: string,
    importer: string | undefined,
    resolved: boolean
  ) => boolean;

  assert.equal(external("debug", undefined, false), true);
  assert.equal(external("extra", undefined, false), true);
  assert.equal(external("theirs", undefined, false), true);
  assert.equal(external("uncatalogued", undefined, false), false);
  // a resolved id is a file, not a specifier
  assert.equal(external("debug", undefined, true), false);
  assert.ok(config.optimizeDeps.exclude.includes("debug"));
});

// There is no node_modules here, so `debug` is unresolvable: esbuild only gets
// through this build if the plugin left it alone.
test("esbuild: the catalogued import stays bare, our own source comes in", async () => {
  const result = await build({
    entryPoints: ["entry.js"],
    absWorkingDir: dir,
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [esbuild()],
  });

  const output = result.outputFiles[0].text;
  assert.match(output, /from "debug"/, "the catalog resolves this one");
  assert.match(output, /local-source/, "our own module is bundled");
});

// The built directory is the package patchwork sees. Leave imports.json behind
// and it resolves nothing, silently, on someone else's machine. It goes where
// the exports say, so a package that declares ./dist/imports.json gets it back
// there after a build that emptied dist.
function context() {
  const warnings: string[] = [];
  return { warnings, warn: (message: string) => warnings.push(message) };
}

/** A package whose only content is the two files that decide this. */
async function packageAt(exports?: Record<string, string>) {
  const own = await mkdtemp(join(tmpdir(), "pop-vite-"));
  await writeFile(
    join(own, "package.json"),
    JSON.stringify(exports ? { name: "tool", exports } : { name: "tool" })
  );
  return own;
}

test("vite: puts imports.json where the exports say", async () => {
  const own = await packageAt({ "./imports.json": "./dist/imports.json" });
  await mkdir(join(own, "dist"), { recursive: true });
  await writeFile(join(own, "dist/imports.json"), JSON.stringify({ debug: "x" }));

  const plugin = vite({ root: own });
  await plugin.configResolved({ root: own, build: { outDir: "dist" } });
  // what a build does to its output directory
  await rm(join(own, "dist"), { recursive: true, force: true });

  const ctx = context();
  await plugin.writeBundle.call(ctx);

  const written = await readFile(join(own, "dist/imports.json"), "utf-8");
  assert.deepEqual(JSON.parse(written), { debug: "x" });
  assert.deepEqual(ctx.warnings, []);
  await rm(own, { recursive: true, force: true });
});

test("vite: undeclared, it lands in the build directory, with a warning", async () => {
  const own = await packageAt();
  await writeFile(join(own, "imports.json"), JSON.stringify({ debug: "x" }));

  const plugin = vite({ root: own });
  await plugin.configResolved({ root: own, build: { outDir: "build" } });
  const ctx = context();
  await plugin.writeBundle.call(ctx);

  assert.ok(await readFile(join(own, "build/imports.json"), "utf-8"));
  assert.match(ctx.warnings[0], /Add "\.\/imports\.json": "\.\/build\/imports\.json"/);
  await rm(own, { recursive: true, force: true });
});

test("vite: imports false leaves it alone", async () => {
  const own = await packageAt();
  await writeFile(join(own, "imports.json"), JSON.stringify({ debug: "x" }));

  const plugin = vite({ root: own, imports: false });
  await plugin.configResolved({ root: own, build: { outDir: "dist" } });
  await plugin.writeBundle.call(context());

  await assert.rejects(() => readFile(join(own, "dist/imports.json"), "utf-8"));
  await rm(own, { recursive: true, force: true });
});

test("esbuild: writes imports.json into the outdir, and warns", async () => {
  const outdir = join(dir, "out");
  const result = await build({
    entryPoints: ["entry.js"],
    absWorkingDir: dir,
    outdir,
    bundle: true,
    format: "esm",
    logLevel: "silent",
    plugins: [esbuild()],
  });

  const written = await readFile(join(outdir, "imports.json"), "utf-8");
  assert.deepEqual(JSON.parse(written), {
    debug: `${PREFIX}debug@4.4.3/src/browser.js`,
  });
  assert.match(result.warnings[0].text, /doesn't export "\.\/imports\.json"/);
  await rm(outdir, { recursive: true, force: true });
});
