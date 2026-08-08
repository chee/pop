import process from "node:process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  collect,
  materialise,
  readJson,
  isResolvable,
  splitPackage,
  type Files,
  type Pkg,
} from "./materialise.ts";
import { generate, type Maps } from "./generate.ts";
import { buildCatalog, countDirs, walk, type Catalog } from "./doc.ts";
import { findCommonJs } from "./cjs.ts";
import { IMPORTS_EXPORT, importsAt } from "./imports.ts";
import {
  catalogPath as toCatalogPath,
  placementFor,
  isProvided,
  readCatalog,
  readPopConfig,
  requireCatalog,
  type PopConfig,
} from "./config.ts";

/** Where a `local` package sits, relative to imports.json. */
export const LOCAL_PATH = "./packages/";

export type BuildOptions = { root?: string; env?: string[] };

export type BuildResult = {
  /** Goes in the package doc; the loader injects it as this package's scope. */
  imports: Record<string, string>;
  /** Goes in the catalog doc. Never global imports. */
  scopes: Record<string, Record<string, string>>;
  catalogTree: Catalog;
  /** How many docs the catalog tree becomes: one per directory. */
  docs: number;
  /** name -> versions, for everything this build would put in the catalog. */
  outgoing: Map<string, string[]>;
  files: Files;
  packages: Map<string, Pkg>;
  catalog: string;
  catalogPath: string;
  /** pop.json, as read for this build. */
  config: PopConfig;
  targets: string[];
  skipped: string[];
  /** Left to the bundler: not materialised, not in the map. */
  bundled: string[];
  /** `name@version/path` -> file, for the packages that go in the build dir. */
  localFiles: Files;
  transpiled: string[];
  reexporters: string[];
  commonjs: string[];
};

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  const root = resolve(options.root ?? process.cwd());
  const pkgJson = await readJson(join(root, "package.json"));
  const catalog = requireCatalog(readCatalog(pkgJson));
  const catalogPath = toCatalogPath(catalog);

  const config: PopConfig = readPopConfig(
    await readJson(join(root, "pop.json")).catch(() => undefined)
  );
  const env = options.env ?? config.env ?? ["browser", "module", "patchwork"];

  const deps = Object.entries((pkgJson.dependencies ?? {}) as Record<string, string>);
  const resolvable = deps.filter(([, spec]) => isResolvable(spec));
  // Only what pop.json shares or keeps locally is resolved here. The rest is
  // the bundler's, and pop has nothing to say about it.
  const placed = (want: string) =>
    resolvable.filter(([name]) => placementFor(name, config) === want).map(([n]) => n);
  const targets = [...placed("catalog"), ...placed("local")];
  const skipped = placed("skip");
  const bundled = placed("bundle");

  const packages = await collect(root, config);
  const { files, transpiled } = await materialise(packages);

  // A local package is served from the build directory, so its urls are
  // relative to imports.json rather than absolute into the catalog.
  const local = new Set(
    [...packages.entries()]
      .filter(([, pkg]) => pkg.placement === "local")
      .map(([key]) => key)
  );

  const maps: Maps = await generate(
    files,
    targets,
    (key) => (local.has(key) ? LOCAL_PATH : catalogPath),
    env,
    (specifier) => isProvided(specifier, config)
  );

  const catalogFiles: Files = new Map();
  const localFiles: Files = new Map();
  for (const [path, entry] of files) {
    (local.has(splitPackage(path)[0]) ? localFiles : catalogFiles).set(path, entry);
  }
  const catalogued = new Map(
    [...packages].filter(([, pkg]) => pkg.placement === "catalog")
  );
  const catalogTree = await buildCatalog(
    catalogFiles,
    catalogued,
    maps,
    catalogPath
  );

  const scoped = Object.values(maps.scopes).flatMap((s) => Object.entries(s));
  const commonjs = await findCommonJs(
    { ...maps.imports, ...Object.fromEntries(scoped) },
    files,
    catalogPath,
    LOCAL_PATH
  );

  return {
    ...maps,
    catalogTree,
    docs: [...catalogTree.packages.values()].reduce(countDirs, 0),
    // Only shared packages can clash. A bundled one is deliberately your own
    // copy, so the catalog holding another version of it is the arrangement
    // working, not a problem.
    outgoing: [...packages.values()]
      .filter((pkg) => pkg.placement === "catalog")
      .reduce((map, pkg) => {
        // A name can appear twice: a nested conflict sends both versions.
        map.set(pkg.name, [...(map.get(pkg.name) ?? []), pkg.version]);
        return map;
      }, new Map<string, string[]>()),
    files,
    packages,
    catalog,
    catalogPath,
    config,
    targets,
    skipped,
    bundled,
    localFiles,
    transpiled,
    reexporters: catalogTree.reexporters,
    commonjs,
  };
}

/**
 * `imports.json` belongs to the package, and goes wherever package.json's
 * exports say. The `local` packages go next to it, under `packages/`, because
 * that is what its relative urls point at — the two are one artifact, and a
 * build that emitted only the map would resolve into an empty directory.
 *
 * The export is added rather than merely warned about, so a bundler that moves
 * the file has somewhere to read the intent from.
 */
export async function writeImports(
  result: BuildResult,
  root: string,
  options: { at?: string; declare?: boolean } = {}
): Promise<{ at: string; declared: boolean; added: boolean; local: number }> {
  const found = await importsAt(root);
  const declared = found.declared;
  const at = declared ? found.at : (options.at ?? found.at);
  const target = resolve(root, at);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  await writeFile(target, JSON.stringify(result.imports, null, 2) + "\n");

  for (const [path, entry] of result.localFiles) {
    const file = join(dir, LOCAL_PATH, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, entry.content as string | Uint8Array);
  }
  const local = result.localFiles.size;

  if (declared || options.declare === false) {
    return { at, declared, added: false, local };
  }

  const pkgPath = join(root, "package.json");
  const pkg = await readJson(pkgPath);
  pkg.exports = { ...(pkg.exports ?? {}), [IMPORTS_EXPORT]: at };
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  return { at, declared, added: true, local };
}

/**
 * Optional: dump the catalog to disk for inspection. Pushing does not need it,
 * and a filesystem carries neither the mimeType nor the doc boundaries, so
 * this is a flattened view of the catalog rather than the catalog.
 */
export async function writeCatalog(result: BuildResult, outDir: string) {
  const write = async (path: string, content: string | Uint8Array) => {
    const target = join(outDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  };

  for (const [key, tree] of result.catalogTree.packages) {
    for (const [path, entry] of walk(tree)) {
      await write(`${key}/${path}`, entry.content);
    }
  }
  for (const [name, entry] of Object.entries(result.catalogTree.root)) {
    await write(name, entry.content);
  }
}

export { push } from "./push.ts";
export type { PopConfig } from "./config.ts";
