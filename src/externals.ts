/**
 * What a bundler must not touch.
 *
 * A bundler's instinct is to inline every dependency, which is the one thing a
 * catalog exists to prevent: two tools that meant to share a module end up with
 * a copy each, and a singleton stops being one. So everything the runtime is
 * going to resolve stays a bare specifier — the catalog resolves what
 * `imports.json` names, the page provides what `pop.json` skips — and the
 * bundle carries the rest, which is the default and most of it.
 *
 * This asks the build, not the file: `imports.json` on disk is the last build's
 * answer, and may be stale, missing, or about to be overwritten by this one.
 */

import { packageName, placementFor } from "./config.ts";
import type { BuildResult } from "./index.ts";

export type Externals = {
  /** The bare specifiers, for a bundler that wants a list rather than a test. */
  names: string[];
  /** Whether an import should be left to the runtime. */
  match: (id: string) => boolean;
};

export function externals(result: BuildResult): Externals {
  const resolved = Object.keys(result.imports);
  const config = result.config;

  return {
    names: [...new Set([...resolved, ...result.skipped])],
    match(id) {
      if (id.startsWith("node:")) return true;
      const name = packageName(id);
      if (name === undefined) return false;
      const placement = placementFor(name, config);
      if (placement === "skip") return true;
      if (placement === "bundle") return false;
      // A subpath of a resolved package is resolved too: the map entry points
      // at the package, the rest of the path rides along.
      return resolved.some(
        (key) => id === key || id.startsWith(key.endsWith("/") ? key : `${key}/`)
      );
    },
  };
}
