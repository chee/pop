/**
 * Where `imports.json` lives.
 *
 * The tool only asks for it from a package whose exports advertise one, and it
 * fetches the path that export names — so the export is the answer, not a
 * convention. Every command writes the file where the export says, and a
 * bundler that moves its output has to put it back there.
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const IMPORTS_EXPORT = "./imports.json";

async function readJson(path: string): Promise<any | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return undefined;
  }
}

/**
 * The path the package advertises, and whether it advertises one at all. An
 * undeclared package still gets a file — at the root, the only place anything
 * could guess — but nothing will ever ask for it.
 */
export async function importsAt(
  root: string
): Promise<{ at: string; declared: boolean }> {
  const pkgJson = await readJson(join(root, "package.json"));
  const declared = pkgJson?.exports?.[IMPORTS_EXPORT];
  return typeof declared === "string"
    ? { at: declared, declared: true }
    : { at: IMPORTS_EXPORT, declared: false };
}

/** The file itself, from wherever the exports say it is. */
export async function readImports(root: string): Promise<string | undefined> {
  const { at } = await importsAt(root);
  try {
    return await readFile(resolve(root, at), "utf-8");
  } catch {
    return undefined;
  }
}

export function undeclared(at: string): string {
  return (
    `package.json doesn't export "${IMPORTS_EXPORT}", so patchwork will never` +
    ` ask for it. Add "${IMPORTS_EXPORT}": "${at}" to exports.`
  );
}
