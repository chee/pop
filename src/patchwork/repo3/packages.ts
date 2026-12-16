/**
 * Reading a package straight out of automerge-repo 3: its `package.json`, its
 * `imports.json`, and the plugins its `package.json` lists under
 * `patchwork.plugins` (patchwork-filesystem's package-db: plugins are plain
 * data, and the database imports one through `importUrl` + its `export`).
 */

import {
  stringifyAutomergeUrl,
  type AutomergeUrl,
  type Repo,
} from "automerge-repo-3/slim";
import { defaultBranch, resolvePath } from "./resolve.ts";
import { find } from "./find.ts";

export type PluginRecord = {
  type: string;
  id: string;
  export?: string;
} & Record<string, unknown>;

export type Repo3Package = {
  /** The document, without heads: the database's key for it. */
  key: string;
  /** The document pinned to the heads read. */
  importUrl: string;
  /** The heads, as patchwork writes a version: what follows `#`. */
  version: string;
  /** `/<encoded importUrl>/` on `origin`. */
  base: string;
  packageJson: Record<string, any>;
  imports?: Record<string, unknown>;
  plugins: PluginRecord[];
};

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `./a/b.json` → `["a", "b.json"]` */
const partsOf = (subpath: string) =>
  subpath.replace(/^\.\//, "").split("/").filter(Boolean);

/** What `patchwork.plugins` lists, as the package database keeps it. */
export function pluginRecords(
  packageJson: Record<string, any>,
  base: string,
): PluginRecord[] {
  const byType = packageJson?.patchwork?.plugins;
  if (!isRecord(byType)) return [];
  const plugins: PluginRecord[] = [];
  for (const [type, byId] of Object.entries(byType)) {
    if (!isRecord(byId)) continue;
    for (const [id, entry] of Object.entries(byId)) {
      if (!isRecord(entry)) continue;
      const description: Record<string, unknown> = { ...entry };
      if (typeof description.style === "string") {
        description.style = new URL(description.style, base).href;
      }
      plugins.push({
        ...description,
        type: type.toLowerCase(),
        id: id.toLowerCase(),
      });
    }
  }
  return plugins;
}

export async function readPackage(
  repo: Repo,
  url: string,
  origin: string,
  signal?: AbortSignal,
): Promise<Repo3Package> {
  const patience = signal ?? AbortSignal.timeout(30_000);
  let handle = await find<unknown>(repo, url as AutomergeUrl, patience);
  const branch = defaultBranch(handle.doc());
  if (branch) handle = await find<unknown>(repo, branch, patience);
  const heads = handle.heads();
  const key = stringifyAutomergeUrl({ documentId: handle.documentId });
  const importUrl = stringifyAutomergeUrl({ documentId: handle.documentId, heads });
  const view = handle.view(heads);
  const base = new URL(`/${encodeURIComponent(importUrl)}/`, origin).href;

  const json = async (parts: string[]) => {
    const resolved = await resolvePath(repo, view, parts, signal);
    if (!resolved) return undefined;
    const text = typeof resolved.content === "string"
      ? resolved.content
      : new TextDecoder().decode(resolved.content);
    return JSON.parse(text) as unknown;
  };

  const packageJson = await json(["package.json"]);
  if (!isRecord(packageJson)) throw new Error(`no package.json in ${url}`);

  const declared = packageJson.exports?.["./imports.json"];
  const imports = await json(
    partsOf(typeof declared === "string" ? declared : "imports.json"),
  );

  return {
    key,
    importUrl,
    version: importUrl.split("#")[1] ?? "",
    base,
    packageJson,
    imports: isRecord(imports) ? imports : undefined,
    plugins: pluginRecords(packageJson, base),
  };
}
