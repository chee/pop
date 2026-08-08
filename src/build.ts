import process from "node:process";
import { build, stop } from "esbuild";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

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

/** Mirrors the bootloader's externals: the page owns exactly one of each. */
const PROVIDED = [
  "@automerge/*",
  "@inkandswitch/*",
  "@keyhive/*",
  "@codemirror/*",
  "solid-js",
  "solid-js/*",
];

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const result = await build({
  entryPoints: [
    join(root, "src/patchwork/systray.ts"),
    join(root, "src/patchwork/tray.ts"),
  ],
  outdir: out,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  // Anything patchwork provides stays bare, so the page's import map resolves
  // it and the tool never carries its own copy of the runtime.
  external: ["@automerge/*", "@inkandswitch/*", "@keyhive/*", "solid-js", "solid-js/*"],
  metafile: true,
  logLevel: "warning",
});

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
// check the output rather than trusting the config.
for (const [file, meta] of Object.entries(result.metafile!.outputs)) {
  const bundled = Object.keys(meta.inputs).filter((input) =>
    /(^|\/)node_modules\//.test(input)
  );
  if (bundled.length) {
    throw new Error(
      `pop: ${file} bundled ${bundled.slice(0, 3).join(", ")} — the page` +
        ` provides these, and a second copy of one is a broken singleton`
    );
  }
}

for (const [file, meta] of Object.entries(result.metafile!.outputs)) {
  console.log(`  ${file}  ${(meta.bytes / 1024).toFixed(1)}kB`);
}
console.log(`pop: built ${out} and ${join(root, "dist")}`);
await stop();
process.exit(0);
