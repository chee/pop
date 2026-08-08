/**
 * What a bundler must not touch.
 *
 * A bundler's instinct is to inline every dependency, which is the one thing a
 * catalog exists to prevent: two tools that meant to share a module end up with
 * a copy each, and a singleton stops being one. So everything the runtime is
 * going to resolve stays a bare specifier — the catalog resolves what
 * `imports.json` names, the page provides what `pop.json` skips — and the
 * bundle carries only this package's own source.
 *
 * The bundler plugins (`pop/vite`, `pop/esbuild`) are two ways of saying this
 * same list to two different bundlers.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { packageName, placementFor, readPopConfig } from "./config.ts";
import { readImports } from "./imports.ts";

export type Externals = {
  /** The bare specifiers, for a bundler that wants a list rather than a test. */
  names: string[];
  /** Whether an import should be left to the runtime. */
  match: (id: string) => boolean;
};

async function readJson(path: string): Promise<any | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return undefined;
  }
}


/**
 * What this package resolves at runtime rather than at build time. Before the
 * first `pop cat pack` there is no `imports.json`, so the dependencies pop is
 * about to catalogue stand in for it — a build that happens first still gets
 * the same answer.
 */
export async function externals(root: string): Promise<Externals> {
  const pkgJson = (await readJson(join(root, "package.json"))) ?? {};
  const config = readPopConfig(await readJson(join(root, "pop.json")));

  const text = await readImports(root);
  let imports: unknown;
  try {
    imports = text === undefined ? undefined : JSON.parse(text);
  } catch {
    imports = undefined;
  }

  const catalogued = Object.keys(
    imports && typeof imports === "object" && !Array.isArray(imports)
      ? (imports as Record<string, string>)
      : (pkgJson.dependencies ?? {})
  );
  const provided = Object.keys(pkgJson.dependencies ?? {}).filter(
    (name) => placementFor(name, config) === "skip"
  );

  return {
    names: [...new Set([...catalogued, ...provided])],
    match(id) {
      if (id.startsWith("node:")) return true;
      const name = packageName(id);
      if (name === undefined) return false;
      if (placementFor(name, config) === "skip") return true;
      // A subpath of a catalogued package is catalogued too: the map entry
      // resolves the package, the rest of the path rides along.
      return catalogued.some(
        (key) => id === key || id.startsWith(key.endsWith("/") ? key : `${key}/`)
      );
    },
  };
}
