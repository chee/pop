/**
 * `pop/vite` — a vite plugin that leaves catalogued imports alone.
 *
 * ```js
 * // vite.config.js
 * import pop from "pop/vite"
 * export default { plugins: [pop()] }
 * ```
 *
 * What it externalises, and why, is in ./externals.ts.
 */

import process from "node:process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { externals } from "./externals.ts";
import { importsAt, readImports, undeclared } from "./imports.ts";

export type PopViteOptions = {
  /** Where package.json, pop.json and imports.json live. Defaults to vite's root. */
  root?: string;
  /** Extra bare specifiers to leave alone. */
  external?: string[];
  /** Keep imports.json where the exports say. On by default. */
  imports?: boolean;
};

type RollupExternal =
  | string
  | RegExp
  | (string | RegExp)[]
  | ((id: string, importer: string | undefined, resolved: boolean) => boolean | null | void)
  | undefined;

function already(
  external: RollupExternal,
  id: string,
  importer: string | undefined,
  resolved: boolean
): boolean {
  if (typeof external === "function") return Boolean(external(id, importer, resolved));
  const patterns = external === undefined ? [] : [external].flat();
  return patterns.some((pattern) =>
    typeof pattern === "string" ? pattern === id : pattern.test(id)
  );
}

export default function pop(options: PopViteOptions = {}) {
  let root = resolve(options.root ?? process.cwd());
  let outDir = "dist";
  // Read before the build empties the output directory it may be sitting in.
  let pending: Promise<string | undefined> = readImports(root);

  return {
    name: "pop",
    enforce: "pre" as const,
    async config(config: any) {
      root = resolve(options.root ?? config.root ?? process.cwd());
      const { names, match } = await externals(root);
      const extra = new Set(options.external ?? []);
      const previous: RollupExternal = config.build?.rollupOptions?.external;

      return {
        build: {
          rollupOptions: {
            external: (id: string, importer: string | undefined, resolved: boolean) => {
              // A resolved id is a file on disk, so only bare specifiers are ours.
              if (!resolved && (extra.has(id) || match(id))) return true;
              return already(previous, id, importer, resolved);
            },
          },
        },
        // Prebundling would rewrite these to a served copy, which is the same
        // duplicate by another route.
        optimizeDeps: { exclude: [...names, ...extra] },
      };
    },

    // Awaited by vite, and awaiting the read here is the point: the build is
    // about to empty the directory the file may be sitting in.
    async configResolved(config: any) {
      root = resolve(options.root ?? config.root ?? process.cwd());
      outDir = config.build?.outDir ?? outDir;
      pending = Promise.resolve(await readImports(root));
    },

    // writeBundle, not generateBundle: the file goes where the exports say,
    // which may be outside the bundle entirely, and the output directory has
    // been emptied by now.
    async writeBundle(this: any) {
      if (options.imports === false) return;
      const source = await pending;
      if (source === undefined) return;

      const { at, declared } = await importsAt(root);
      const target = declared
        ? resolve(root, at)
        : resolve(root, outDir, "imports.json");
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);

      if (!declared) this.warn(`pop: ${undeclared(`./${relative(root, target)}`)}`);
    },
  };
}
