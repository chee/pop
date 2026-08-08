import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { collect, materialise, readJson, isCatalogable } from "./materialise.ts";
import { generate, type Maps } from "./generate.ts";
import { findCommonJs } from "./cjs.ts";

export type BuildOptions = {
  /** Project root — the package being built. */
  root?: string;
  /** Where the catalog tree lives on disk. */
  catalogDir?: string;
  /** The catalog's URL path once published, e.g. `/automerge%3A<id>/`. */
  catalogPath?: string;
  /** Dependencies to resolve for this package alone, not shared. */
  local?: string[];
  env?: string[];
};

export type BuildResult = {
  /** Belongs in the package doc; the loader injects it as the package's scope. */
  imports: Record<string, string>;
  /** Belongs in the catalog doc. Never global imports. */
  scopes: Record<string, Record<string, string>>;
  added: string[];
  targets: string[];
  /** Entries whose source is CommonJS — these will not load in a browser. */
  commonjs: string[];
};

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  const root = resolve(options.root ?? process.cwd());
  const catalogDir = resolve(options.catalogDir ?? join(root, "catalog"));
  const catalogPath = options.catalogPath ?? "/catalog/";
  const env = options.env ?? ["browser", "module", "patchwork"];

  const pkg = await readJson(join(root, "package.json"));
  const targets = Object.entries(
    (pkg.dependencies ?? {}) as Record<string, string>
  )
    .filter(([, spec]) => isCatalogable(spec))
    .map(([name]) => name);

  await mkdir(catalogDir, { recursive: true });
  const added = await materialise(await collect(root), catalogDir);
  const maps: Maps = targets.length
    ? await generate(catalogDir, targets, catalogPath, env)
    : { imports: {}, scopes: {} };

  const scoped = Object.values(maps.scopes).flatMap((s) => Object.entries(s));
  const commonjs = await findCommonJs(
    { ...maps.imports, ...Object.fromEntries(scoped) },
    catalogDir,
    catalogPath
  );

  return { ...maps, added, targets, commonjs };
}

/**
 * The two artifacts go to two different places: `imports.json` into the
 * package, `scopes.json` into the catalog. Nothing is written globally.
 */
export async function write(
  result: BuildResult,
  { root, catalogDir }: { root: string; catalogDir: string }
): Promise<void> {
  await writeFile(
    join(root, "imports.json"),
    JSON.stringify(result.imports, null, 2) + "\n"
  );
  await writeFile(
    join(catalogDir, "scopes.json"),
    JSON.stringify(result.scopes, null, 2) + "\n"
  );
}
