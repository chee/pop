import { init as initEsm, parse as parseEsm } from "es-module-lexer";

export type File = { content: string; mimeType: string };

export const JS_MIME = "text/javascript";

/**
 * Re-exporters live at `<name>` and `<name>@<version>` in the catalog, so a
 * module can be imported by URL with no import map at all — which is what makes
 * a hand-written package possible. They have no extension, so the mimeType has
 * to be set explicitly; the resolver serves a bare string as JSON otherwise.
 */
export async function reexporter(
  target: string,
  entrySource: string
): Promise<File> {
  await initEsm;
  const specifier = JSON.stringify(target);
  const lines = [`export * from ${specifier};`];
  if (await hasDefault(entrySource)) {
    lines.push(`export { default } from ${specifier};`);
  }
  return { content: lines.join("\n") + "\n", mimeType: JS_MIME };
}

async function hasDefault(source: string): Promise<boolean> {
  await initEsm;
  try {
    const [, exports] = parseEsm(source);
    return exports.some((e) => e.n === "default");
  } catch {
    return false;
  }
}

/**
 * `export *` does not forward a default export, and a package whose entry is
 * `export default` only would otherwise re-export nothing.
 */
export function reexporterKeys(
  name: string,
  version: string
): { alias: string; versioned: string } {
  return { alias: name, versioned: `${name}@${version}` };
}
