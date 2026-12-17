import process from "node:process";
import { build, type Plugin, stop } from "esbuild";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { SHARED } from "./patchwork/repo3/shared.ts";

/**
 * Build the patchwork tool into a directory that *is* a patchwork package: a
 * package.json patchwork can resolve, and browser-ready modules. Push that
 * directory to a doc and it is a tool.
 *
 * It is built rather than shipped as source because patchwork imports the entry
 * straight into the browser, which will not run TypeScript.
 *
 * The two entry points stay two files. systray.ts is read by the module-loader
 * worker, which has no import map and structuredClones what it finds, so it
 * must carry no imports; the tool itself arrives through the dynamic import in
 * `load()`. Bundling them together would put the whole tool in the worker's
 * path, which is the thing that split is avoiding.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "tool");

/**
 * What the page provides, and the tool takes from it: the page owns exactly
 * one of each. Not automerge or keyhive, which the bootloader provides too:
 * the page's are automerge-repo 2, and the tray's repo 3 node brings its own.
 */
const PROVIDED = [
  "@inkandswitch/*",
  "@codemirror/*",
  "solid-js",
  "solid-js/*",
];

/**
 * The automerge-repo 3 stack, bundled into the tray's lazy repo 3 chunk. pop's
 * own CLI is on automerge-repo 2, so in source repo 3 and its automerge are
 * imported as `automerge-repo-3/…` and `automerge-3/…` (deno.json); here
 * they're resolved from where @automerge/automerge-repo-keyhive finds them,
 * so there is one copy of each, the one keyhive's backend was built against.
 */
const BUNDLED = [
  "resolve.exports",
  "@automerge/automerge",
  "@automerge/automerge-repo",
  "@automerge/automerge-repo-keyhive",
  "@automerge/automerge-repo-subduction",
  "@automerge/automerge-repo-subduction-network-websocket",
  "@automerge/automerge-repo-subduction-storage-indexeddb",
  "@automerge/subduction",
  "@keyhive/keyhive",
  "bs58check",
  "bs58",
  "base-x",
  "@noble/hashes",
  "cbor-x",
  "debug",
  "ms",
  "eventemitter3",
  "es-module-lexer",
];

/**
 * Where `name` is installed as seen from `from`: node's own lookup, up the
 * node_modules directories, by hand, since `exports` can hide package.json.
 */
function packageDir(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`pop: can't find ${name} from ${from}`);
  }
}

const keyhiveDir = packageDir("@automerge/automerge-repo-keyhive", root);
const repo3Dir = packageDir("@automerge/automerge-repo", keyhiveDir);
const automerge3Dir = packageDir("@automerge/automerge", repo3Dir);

/**
 * The repo 3 stack's wasm, kept out of the bundle: the repo 3 chunk fetches
 * each one from `./<name>.wasm` beside itself (repo3/node.ts), so they're
 * copied into the tool flat, next to the chunks.
 */
const WASM = {
  "automerge.wasm": join(automerge3Dir, "dist/automerge.wasm"),
  "subduction.wasm": join(packageDir("@automerge/subduction", keyhiveDir), "dist/subduction.wasm"),
  "keyhive.wasm": join(packageDir("@keyhive/keyhive", keyhiveDir), "dist/keyhive.wasm"),
};

const repo3Aliases: Plugin = {
  name: "pop-repo3-aliases",
  setup(build) {
    const alias = (prefix: string, name: string, dir: string) =>
      build.onResolve({ filter: new RegExp(`^${prefix}/`) }, (args) =>
        build.resolve(`${name}/${args.path.slice(prefix.length + 1)}`, {
          kind: args.kind,
          resolveDir: dirname(dir),
        })
      );
    alias("automerge-repo-3", "@automerge/automerge-repo", repo3Dir);
    alias("automerge-3", "@automerge/automerge", automerge3Dir);
  },
};

/**
 * tool/ is rebuilt from nothing, but it's also the directory pushwork syncs, and
 * its .pushwork says which doc that is. So that moves out beside tool/ for the
 * build and back in after, even if the build fails. A stash left by a build
 * that died before it could put it back goes back first.
 */
const pushwork = join(out, ".pushwork");
const stash = join(root, ".tool.pushwork");
if (existsSync(stash) && !existsSync(pushwork)) {
  await mkdir(out, { recursive: true });
  await rename(stash, pushwork);
}
if (existsSync(stash)) {
  throw new Error(
    `pop: ${stash} and ${pushwork} both exist — an earlier build left its ` +
      `stash behind; keep whichever is right and remove the other`
  );
}
const stashed = existsSync(pushwork);
if (stashed) await rename(pushwork, stash);

try {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  // The entry on its own, so it can't share a chunk of esbuild's helpers with
  // the tray (splitting would make that a static import). Its one import is
  // the tray, dynamically, which stays a sibling file.
  await build({
    entryPoints: [join(root, "src/patchwork/systray.ts")],
    outdir: out,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    plugins: [{
      name: "pop-tray-sibling",
      setup(build) {
        build.onResolve({ filter: /^\.\/tray\.ts$/ }, () => ({
          path: "./tray.js",
          external: true,
        }));
      },
    }],
    logLevel: "warning",
  });

  // The tray, and the repo 3 stack it lends repo 3 tools (repo3/shared.ts):
  // entries of one build, so they share its chunks, and a tool's
  // `@automerge/automerge-repo` is the very module the tray's node runs on.
  // Named here so they come out flat, beside the chunks and the wasm.
  const result = await build({
    entryPoints: {
      tray: join(root, "src/patchwork/tray.ts"),
      ...Object.fromEntries(
        Object.keys(SHARED).map((file) => [
          file.replace(/\.js$/, ""),
          join(root, "src/patchwork/repo3/shared", file.replace(/^shared-/, "").replace(/\.js$/, ".ts")),
        ])
      ),
    },
    outdir: out,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    // Anything patchwork provides stays bare, so the page's import map resolves
    // it and the tool never carries its own copy of the runtime.
    external: PROVIDED,
    conditions: ["browser"],
    plugins: [repo3Aliases],
    metafile: true,
    logLevel: "warning",
  });

  for (const [name, from] of Object.entries(WASM)) {
    await copyFile(from, join(out, name));
  }

  // The bundler plugins are built for the same reason the tool is: they are
  // imported by someone else's toolchain, which runs node, which will not run
  // TypeScript. One file each, since a build imports one of them.
  await build({
    entryPoints: [join(root, "src/vite.ts"), join(root, "src/esbuild.ts")],
    outdir: join(root, "dist"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    packages: "external",
    logLevel: "warning",
  });

  const { version } = JSON.parse(
    await readFile(join(root, "package.json"), "utf-8")
  );

  await writeFile(
    join(out, "package.json"),
    JSON.stringify(
      {
        name: "pop",
        version,
        type: "module",
        exports: {
          ".": { patchwork: "./systray.js", import: "./systray.js" },
        },
      },
      null,
      2
    ) + "\n"
  );

  const entry = await readFile(join(out, "systray.js"), "utf-8");
  if (/^\s*import\s/m.test(entry)) {
    throw new Error(
      "pop: tool/systray.js has a static import — the module-loader worker has " +
        "no import map and will fail to enumerate the plugins"
    );
  }

  // esbuild only leaves a bare specifier alone if it is external or unresolvable.
  // Installing solid-js here for its types would quietly flip it to bundled, so
  // check the output rather than trusting the config: only the repo 3 stack
  // may come from node_modules.
  const packageOf = (input: string) =>
    input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*node_modules\/)/)?.[1];
  for (const [file, meta] of Object.entries(result.metafile!.outputs)) {
    const bundled = Object.keys(meta.inputs).filter((input) =>
      /(^|\/)node_modules\//.test(input) && !BUNDLED.includes(packageOf(input)!)
    );
    if (bundled.length) {
      throw new Error(
        `pop: ${file} bundled ${bundled.slice(0, 3).join(", ")} — the page` +
          ` provides these, and a second copy of one is a broken singleton`
      );
    }
  }

  // The wasm is fetched from `./` by whichever chunk starts it, and the
  // shared modules are found beside the tray: so nothing may be in a folder.
  // And none of it may carry its wasm inlined after all.
  for (const [file, meta] of Object.entries(result.metafile!.outputs)) {
    if (dirname(resolve(root, file)) !== out) {
      throw new Error(`pop: ${file} isn't at the top of tool/, beside the wasm`);
    }
    const inlined = Object.keys(meta.inputs).find((input) => /wasm-base64|\.wasm\.base64/.test(input));
    if (inlined) throw new Error(`pop: ${file} inlined ${inlined}`);
  }

  for (const [file, meta] of Object.entries(result.metafile!.outputs)) {
    console.log(`  ${file}  ${(meta.bytes / 1024).toFixed(1)}kB`);
  }
  for (const name of Object.keys(WASM)) {
    const { size } = await stat(join(out, name));
    console.log(`  tool/${name}  ${(size / 1024).toFixed(1)}kB`);
  }
  console.log(`pop: built ${out} and ${join(root, "dist")}`);
} finally {
  if (stashed) {
    await mkdir(out, { recursive: true });
    await rename(stash, pushwork);
  }
}

await stop();
process.exit(0);
