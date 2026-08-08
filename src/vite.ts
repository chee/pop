/**
 * `pop/vite` — a vite plugin that leaves catalogued imports alone.
 *
 * ```js
 * // vite.config.js
 * import pop from "pop/vite"
 * export default { plugins: [pop()] }
 * ```
 *
 * It runs the same build `pop imports emit` runs, rather than reading the
 * imports.json lying around: that file is the last build's answer, and this
 * build is about to replace it. What it externalises, and why, is in
 * ./externals.ts.
 */

import process from "node:process";
import { resolve } from "node:path";
import { build, writeImports, type BuildResult } from "./index.ts";
import { externals } from "./externals.ts";
import { undeclared } from "./imports.ts";

export type PopViteOptions = {
  /** Where package.json, pop.json and node_modules live. Defaults to vite's root. */
  root?: string;
  /** Extra bare specifiers to leave alone. */
  external?: string[];
  /** Write imports.json, and the local packages beside it. On by default. */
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
  let pending: Promise<BuildResult> | undefined;

  return {
    name: "pop",
    enforce: "pre" as const,

    async config(config: any) {
      root = resolve(options.root ?? config.root ?? process.cwd());
      pending = build({ root });

      const { names, match } = externals(await pending);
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

    configResolved(config: any) {
      outDir = config.build?.outDir ?? outDir;
    },

    // writeBundle, not generateBundle: imports.json goes where the exports say,
    // which may be outside the bundle entirely, and the output directory has
    // been emptied by now.
    async writeBundle(this: any) {
      if (options.imports === false || !pending) return;
      const result = await pending;
      const { at, declared, local } = await writeImports(result, root, {
        at: `./${outDir}/imports.json`,
        declare: false,
      });
      this.info?.(`pop: ${at}${local ? `, ${local} local file(s)` : ""}`);
      if (!declared) this.warn(`pop: ${undeclared(at)}`);
    },
  };
}
