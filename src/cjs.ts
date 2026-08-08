import { readFile } from "node:fs/promises";
import { join } from "node:path";

const CJS = /(^|[^.\w$])(require\s*\(|module\.exports|exports\.[A-Za-z_$])/;

/**
 * A CommonJS entry has no meaning in a browser and its dependencies are not
 * traced, so it silently resolves to nothing. Until pop converts CJS, the least
 * it can do is refuse to be quiet about it.
 */
export async function findCommonJs(
  entries: Record<string, string>,
  catalogDir: string,
  catalogPath: string
): Promise<string[]> {
  const prefix = catalogPath.endsWith("/") ? catalogPath : `${catalogPath}/`;
  const cjs: string[] = [];
  for (const [specifier, url] of Object.entries(entries)) {
    if (!url.startsWith(prefix)) continue;
    try {
      const source = await readFile(join(catalogDir, url.slice(prefix.length)), "utf-8");
      if (CJS.test(source)) cjs.push(`${specifier} (${url.slice(prefix.length)})`);
    } catch {}
  }
  return cjs;
}
