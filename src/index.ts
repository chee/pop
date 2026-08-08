import process from "node:process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  collect,
  materialise,
  readJson,
  isResolvable,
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
  targets: string[];
  skipped: string[];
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
  const targets = resolvable
    .filter(([name]) => placementFor(name, config) !== "skip")
    .map(([name]) => name);
  const skipped = resolvable
    .filter(([name]) => placementFor(name, config) === "skip")
    .map(([name]) => name);

  const packages = await collect(root, config);
  const { files, transpiled } = await materialise(packages);

  const pinned = Object.fromEntries(
    [...packages.values()]
      .filter((p) => p.placement === "local")
      .map((p) => [p.name, p.version])
  );

  const maps: Maps = await generate(
    files,
    targets,
    catalogPath,
    env,
    pinned,
    (specifier) => isProvided(specifier, config)
  );
  const catalogTree = await buildCatalog(files, packages, maps, catalogPath);

  const scoped = Object.values(maps.scopes).flatMap((s) => Object.entries(s));
  const commonjs = await findCommonJs(
    { ...maps.imports, ...Object.fromEntries(scoped) },
    files,
    catalogPath
  );

  return {
    ...maps,
    catalogTree,
    docs: [...catalogTree.packages.values()].reduce(countDirs, 0),
    outgoing: [...packages.values()].reduce((map, pkg) => {
      // A name can appear twice: a nested conflict sends both versions.
      map.set(pkg.name, [...(map.get(pkg.name) ?? []), pkg.version]);
      return map;
    }, new Map<string, string[]>()),
    files,
    packages,
    catalog,
    catalogPath,
    targets,
    skipped,
    transpiled,
    reexporters: catalogTree.reexporters,
    commonjs,
  };
}

/**
 * `imports.json` belongs to the package. Nothing is written globally.
 *
 * The export is added rather than merely warned about: the loader only asks
 * for the file when a package advertises it, because asking every package and
 * taking the 404 makes the automerge worker log a failure per package.
 */
export async function writeImports(
  result: BuildResult,
  root: string
): Promise<{ at: string; added: boolean }> {
  const { at, declared } = await importsAt(root);
  const target = resolve(root, at);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(result.imports, null, 2) + "\n");
  if (declared) return { at, added: false };

  const pkgPath = join(root, "package.json");
  const pkg = await readJson(pkgPath);
  pkg.exports = { ...(pkg.exports ?? {}), [IMPORTS_EXPORT]: at };
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  return { at, added: true };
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
