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
  catalogPath: string
): Promise<string[]> {
  const prefix = catalogPath.endsWith("/") ? catalogPath : `${catalogPath}/`;
  const cjs: string[] = [];
  for (const [specifier, url] of Object.entries(entries)) {
    if (!url.startsWith(prefix)) continue;
    const file = files.get(url.slice(prefix.length));
    if (typeof file?.content !== "string") continue;
    if (CJS.test(file.content) && !file.content.startsWith(MARKER)) {
      cjs.push(`${specifier} (${url.slice(prefix.length)})`);
    }
  }
  return cjs;
}
