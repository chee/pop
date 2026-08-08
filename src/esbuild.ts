/**
 * `pop/esbuild` — an esbuild plugin that leaves catalogued imports alone.
 *
 * ```js
 * await esbuild.build({
 *   entryPoints: ["src/index.ts"],
 *   bundle: true,
 *   format: "esm",
 *   plugins: [pop()],
 * })
 * ```
 *
 * It runs the same build `pop imports emit` runs, rather than reading the
 * imports.json lying around. What it externalises, and why, is in
 * ./externals.ts.
 */

import process from "node:process";
import { dirname, relative, resolve } from "node:path";
import { build as popBuild, writeImports, type BuildResult } from "./index.ts";
import { externals } from "./externals.ts";
import { undeclared } from "./imports.ts";

export type PopEsbuildOptions = {
  /** Where package.json, pop.json and node_modules live. Defaults to the working directory. */
  root?: string;
  /** Extra bare specifiers to leave alone. */
  external?: string[];
  /** Write imports.json, and the local packages beside it. On by default. */
  imports?: boolean;
};

type OnResolveArgs = { path: string; kind: string };
type Build = {
  initialOptions: {
    absWorkingDir?: string;
    outdir?: string;
    outfile?: string;
    write?: boolean;
  };
  onResolve: (
    options: { filter: RegExp },
    callback: (
      args: OnResolveArgs
    ) => Promise<{ path: string; external: true } | undefined>
  ) => void;
  onEnd: (callback: () => Promise<{ warnings?: { text: string }[] }>) => void;
};

export default function pop(options: PopEsbuildOptions = {}) {
  return {
    name: "pop",
    setup(build: Build) {
      const root = resolve(
        options.root ?? build.initialOptions.absWorkingDir ?? process.cwd()
      );
      const pending: Promise<BuildResult> = popBuild({ root });
      const extra = new Set(options.external ?? []);

      // Bare specifiers only — a relative or absolute path is the bundle's own
      // source. An entry point is the build's subject even when it looks bare.
      build.onResolve({ filter: /^[^./]/ }, async ({ path, kind }) => {
        if (kind === "entry-point") return undefined;
        const { match } = externals(await pending);
        return extra.has(path) || match(path)
          ? { path, external: true as const }
          : undefined;
      });

      const { outdir, outfile, write } = build.initialOptions;
      const out = outdir ?? (outfile ? dirname(outfile) : undefined);
      // A build that keeps its output in memory has nowhere to put a file.
      if (options.imports === false || write === false || out === undefined) return;

      build.onEnd(async () => {
        const directory = resolve(
          build.initialOptions.absWorkingDir ?? process.cwd(),
          out
        );
        const { at, declared } = await writeImports(await pending, root, {
          at: `./${relative(root, directory)}/imports.json`,
          declare: false,
        });
        return declared ? {} : { warnings: [{ text: `pop: ${undeclared(at)}` }] };
      });
    },
  };
}
