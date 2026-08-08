import type { Files } from "./materialise.ts";
import { MARKER } from "./transpile.ts";

const CJS = /(^|[^.\w$])(require\s*\(|module\.exports|exports\.[A-Za-z_$])/;

/**
 * Anything still CommonJS after transpilation cannot load in a browser and its
 * dependencies were never traced, so it would resolve to nothing at runtime.
 * Report it rather than emit a map that fails silently.
 */
export async function findCommonJs(
  entries: Record<string, string>,
  files: Files,
  ...roots: string[]
): Promise<string[]> {
  const prefixes = roots.map((root) => (root.endsWith("/") ? root : `${root}/`));
  const cjs: string[] = [];
  for (const [specifier, url] of Object.entries(entries)) {
    const prefix = prefixes.find((p) => url.startsWith(p));
    if (!prefix) continue;
    const path = url.slice(prefix.length);
    const file = files.get(path);
    if (typeof file?.content !== "string") continue;
    if (CJS.test(file.content) && !file.content.startsWith(MARKER)) {
      cjs.push(`${specifier} (${path})`);
    }
  }
  return cjs;
}
